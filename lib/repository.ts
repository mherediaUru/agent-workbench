import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, transaction } from "./db";
import { templateInfo, type Agent, type Approval, type Backend, type DatasetCase, type Evaluation, type Run, type RunEvent, type Template, type Version } from "./domain";

import { RequestError } from "./errors";

const versionFields = `v.id,v.agent_id AS "agentId",v.number,v.prompt,v.model,v.tools,v.source_id AS "sourceId",v.created_at AS "createdAt",a.template`;
const runFields = `r.id,r.version_id AS "versionId",v.number AS "versionNumber",a.name AS "agentName",
  a.template,v.model,r.backend,v.source_id AS "sourceId",d.name AS "sourceName",d.number AS "sourceNumber",r.status,r.created_at AS "createdAt",r.updated_at AS "updatedAt",r.approval,r.error`;
const runJoin = "FROM runs r JOIN versions v ON v.id=r.version_id JOIN agents a ON a.id=v.agent_id LEFT JOIN data_sources d ON d.id=v.source_id AND d.owner=r.owner";

export async function getVersion(id: string, owner: string) {
  const [version] = await query<Version>(`SELECT ${versionFields} FROM versions v JOIN agents a ON a.id=v.agent_id
    WHERE v.id=$1 AND (a.owner=$2 OR ($3::boolean AND a.builtin))`, [id, owner, owner.startsWith("demo:")]);
  return version;
}

export async function listAgents(owner: string) {
  const [agents, versions] = await Promise.all([
    query<Omit<Agent, "versions">>(`SELECT a.id,a.name,a.template,a.active_version_id AS "activeVersionId",
      COALESCE((SELECT array_agg(DISTINCT r.version_id) FROM releases r WHERE r.agent_id=a.id), '{}') AS "publishedVersionIds"
      FROM agents a WHERE a.owner=$1 AND NOT a.builtin ORDER BY a.created_at DESC`, [owner]),
    query<Version>(`SELECT ${versionFields} FROM versions v JOIN agents a ON a.id=v.agent_id WHERE a.owner=$1 AND NOT a.builtin ORDER BY v.number DESC`, [owner]),
  ]);
  return agents.map((agent) => ({ ...agent, versions: versions.filter(({ agentId }) => agentId === agent.id) }));
}

type NewVersion = Pick<Version, "prompt" | "model" | "tools" | "sourceId">;

async function insertVersion(client: PoolClient, owner: string, agentId: string, config: NewVersion, template: Template) {
  const allowed = new Set(templateInfo[template].tools);
  if (config.tools.some((name) => !allowed.has(name))) throw new RequestError(400, "Choose tools from the selected template.");
  if (config.sourceId) {
    const { rows: [source] } = await client.query<{ hasOrders: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM source_orders o WHERE o.source_id=d.id) AS "hasOrders"
      FROM data_sources d WHERE d.id=$1 AND d.owner=$2
    `, [config.sourceId, owner]);
    if (!source) throw new RequestError(404, "Data source not found.");
    if (template !== "support" && !source.hasOrders) throw new RequestError(400, "This template requires a data source with orders.");
  }
  const next = await client.query<{ number: number }>("SELECT COALESCE(max(number),0)+1 AS number FROM versions WHERE agent_id=$1", [agentId]);
  const id = randomUUID();
  await client.query("INSERT INTO versions (id,agent_id,number,prompt,model,tools,source_id) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, agentId, next.rows[0].number, config.prompt, config.model, [...new Set(config.tools)], config.sourceId]);
  return id;
}

export async function createAgent(owner: string, name: string, template: Template, config: NewVersion) {
  const id = randomUUID();
  const versionId = await transaction(async (client) => {
    await client.query("INSERT INTO agents (id,name,template,owner) VALUES($1,$2,$3,$4)", [id, name, template, owner]);
    return insertVersion(client, owner, id, config, template);
  });
  return { agentId: id, versionId };
}

export async function saveVersion(owner: string, agentId: string, config: NewVersion) {
  return transaction(async (client) => {
    const { rows: [agent] } = await client.query<{ template: Template }>("SELECT template FROM agents WHERE id=$1 AND owner=$2 AND NOT builtin FOR UPDATE", [agentId, owner]);
    if (!agent) throw new RequestError(404, "Agent not found.");
    return insertVersion(client, owner, agentId, config, agent.template);
  });
}

type ChatJob =
  | { runId: string; message: string }
  | { runId: string; approvalId: string; decision: "approve" | "reject" };

export type Job = {
  id: string;
  queue: "chat" | "evaluation";
  owner: string;
  payload: ChatJob | { evaluationId: string };
  attempts: number;
};

async function enqueue(client: PoolClient, owner: string, queue: Job["queue"], payload: Job["payload"]) {
  if (!owner.startsWith("demo:")) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${owner}:${queue}`]);
    const { rowCount } = await client.query("SELECT id FROM jobs WHERE owner=$1 AND queue=$2 AND status IN ('queued','running') LIMIT 1", [owner, queue]);
    if (rowCount) throw new RequestError(409, "Finish the active job before starting another one of this type.");
  }
  const id = randomUUID();
  await client.query("INSERT INTO jobs (id,queue,payload,owner) VALUES($1,$2,$3,$4)", [id, queue, payload, owner]);
  return id;
}

export async function appendEvent(client: Pick<PoolClient, "query">, runId: string, key: string, type: RunEvent["type"], data: unknown) {
  await client.query("INSERT INTO run_events (run_id,event_key,type,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [runId, key, type, JSON.stringify(data)]);
}

export async function getRun(id: string, owner: string) {
  const [run] = await query<Run>(`SELECT ${runFields} ${runJoin} WHERE r.id=$1 AND r.owner=$2`, [id, owner]);
  return run;
}

export function listRuns(owner: string) {
  return query<Run>(`SELECT ${runFields} ${runJoin} WHERE r.owner=$1 ORDER BY r.created_at DESC LIMIT 60`, [owner]);
}

export function runEvents(id: string, owner: string, after = 0, limit = 400) {
  return query<RunEvent>(`SELECT e.id::float8 AS id,e.type,e.data,e.created_at AS "createdAt"
    FROM run_events e JOIN runs r ON r.id=e.run_id WHERE e.run_id=$1 AND r.owner=$2 AND e.id>$3 ORDER BY e.id LIMIT $4`, [id, owner, after, limit]);
}

async function quota(client: PoolClient, key: string, limit: number) {
  const result = await client.query(`
    INSERT INTO demo_usage(quota_key,day,turns) VALUES($1,current_date,1)
    ON CONFLICT(quota_key,day) DO UPDATE SET turns=demo_usage.turns+1 WHERE demo_usage.turns<$2
    RETURNING turns
  `, [key, limit]);
  if (!result.rowCount) throw new RequestError(429, "The daily demo limit has been reached. You can still view the recorded example.");
}

export function startRun(input: { owner: string; versionId: string; message: string; backend: Backend; guest: boolean }) {
  return transaction(async (client) => {
    if (input.guest) {
      await quota(client, input.owner, 5);
      const configured = Number(process.env.WORKBENCH_DEMO_DAILY_LIMIT);
      await quota(client, "public-demo", Number.isInteger(configured) && configured > 0 ? configured : 100);
    }
    const runId = randomUUID();
    await client.query("INSERT INTO runs(id,owner,version_id,backend) VALUES($1,$2,$3,$4)", [runId, input.owner, input.versionId, input.backend]);
    const job = await enqueue(client, input.owner, "chat", { runId, message: input.message });
    await appendEvent(client, runId, `${job}:message`, "message", { text: input.message });
    return runId;
  });
}

export function continueRun(owner: string, runId: string, input: { message: string } | { approvalId: string; decision: "approve" | "reject" }) {
  return transaction(async (client) => {
    const { rows: [run] } = await client.query<{ status: Run["status"]; approval: Approval | null }>(
      "SELECT status,approval FROM runs WHERE id=$1 AND owner=$2 FOR UPDATE", [runId, owner],
    );
    if (!run) throw new RequestError(404, "Conversation not found.");
    if ("message" in input && (owner.startsWith("demo:") || run.status !== "complete")) {
      throw new RequestError(409, "Finish the current step before sending a new message.");
    }
    if ("approvalId" in input && (run.status !== "approval" || input.approvalId !== run.approval?.id)) {
      throw new RequestError(409, "That approval has already been resolved or replaced.");
    }
    if ("message" in input) {
      const { rows: [history] } = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM run_events WHERE run_id=$1 AND type='message'", [runId]);
      if (history.count >= 40) throw new RequestError(409, "This conversation has reached 40 turns. Start a new run to continue.");
    }
    const job = await enqueue(client, owner, "chat", { runId, ...input });
    if ("message" in input) await appendEvent(client, runId, `${job}:message`, "message", { text: input.message });
    else await appendEvent(client, runId, `${job}:decision`, "decision", input);
    await client.query("UPDATE runs SET status='queued',approval=NULL,error=NULL,updated_at=now() WHERE id=$1", [runId]);
  });
}

const datasetScope = `template=$1 AND split=$2 AND source_id IS NOT DISTINCT FROM $4::text
  AND (owner=$3 OR (owner IS NULL AND $4::text IS NULL))`;

export function listDataset(owner: string, template: Template, split: DatasetCase["split"], sourceId: string | null) {
  return query<{ body: DatasetCase }>(`SELECT body FROM datasets WHERE ${datasetScope} ORDER BY created_at,id`,
    [template, split, owner, sourceId]).then((rows) => rows.map(({ body }) => body));
}

export async function saveCase(owner: string, sourceId: string | null, body: DatasetCase) {
  await transaction(async (client) => {
    await client.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [owner]);
    const { rows: [count] } = await client.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM datasets WHERE owner=$1 AND template=$2 AND source_id IS NOT DISTINCT FROM $3::text",
      [owner, body.template, sourceId],
    );
    if (count.total >= 50) throw new RequestError(409, "This template has reached 50 saved cases for this data version.");
    await client.query("INSERT INTO datasets(id,template,split,body,owner,source_id) VALUES($1,$2,$3,$4,$5,$6)",
      [body.id, body.template, body.split, body, owner, sourceId]);
  });
}

export function startEvaluation(owner: string, agentId: string, candidateId: string, requestedBaselineId: string | null, split: DatasetCase["split"]) {
  return transaction(async (client) => {
    const { rows: [agent] } = await client.query<{ template: Template; active: string | null }>(
      "SELECT template,active_version_id AS active FROM agents WHERE id=$1 AND owner=$2 AND NOT builtin", [agentId, owner],
    );
    if (!agent) throw new RequestError(404, "Agent not found.");
    const baselineId = split === "held-out" ? agent.active : requestedBaselineId ?? agent.active;
    const { rows: versions } = await client.query<{ id: string; source_id: string | null }>("SELECT id,source_id FROM versions WHERE agent_id=$1 AND id=ANY($2::text[])", [agentId, [candidateId, baselineId].filter(Boolean)]);
    const candidate = versions.find(({ id }) => id === candidateId);
    if (!candidate || (baselineId && !versions.some(({ id }) => id === baselineId))) {
      throw new RequestError(400, "Choose versions from this agent.");
    }
    if (baselineId === candidateId) throw new RequestError(400, "Choose a candidate different from the baseline.");
    const { rows } = await client.query<{ body: DatasetCase }>(`SELECT body FROM datasets WHERE ${datasetScope} ORDER BY id`,
      [agent.template, split, owner, candidate.source_id]);
    if (!rows.length) throw new RequestError(400, "The selected dataset has no cases.");
    const id = randomUUID();
    await client.query("INSERT INTO evaluations(id,agent_id,candidate_id,baseline_id,split,cases,source_id) VALUES($1,$2,$3,$4,$5,$6,$7)", [id, agentId, candidateId, baselineId, split, JSON.stringify(rows.map(({ body }) => body)), candidate.source_id]);
    await enqueue(client, owner, "evaluation", { evaluationId: id });
    return id;
  });
}

export function listEvaluations(owner: string) {
  return query<Evaluation>(`
    SELECT e.id,e.agent_id AS "agentId",e.candidate_id AS "candidateId",e.baseline_id AS "baselineId",e.source_id AS "sourceId",e.split,e.status,e.gate,e.error,e.created_at AS "createdAt",
      COALESCE((SELECT jsonb_agg(r.body ORDER BY r.case_id,r.version_id) FROM eval_results r WHERE r.eval_id=e.id),'[]') AS results
    FROM evaluations e JOIN agents a ON a.id=e.agent_id WHERE a.owner=$1 ORDER BY e.created_at DESC LIMIT 50
  `, [owner]);
}

export function changeRelease(actor: string, agentId: string, versionId: string, evaluationId?: string) {
  return transaction(async (client) => {
    const { rows: [agent] } = await client.query<{ active: string | null }>(
      "SELECT active_version_id AS active FROM agents WHERE id=$1 AND owner=$2 AND NOT builtin FOR UPDATE", [agentId, actor],
    );
    if (!agent) throw new RequestError(404, "Agent not found.");
    if (agent.active === versionId) return;
    const gate = evaluationId
      ? await client.query(`SELECT id FROM evaluations WHERE id=$1 AND agent_id=$2 AND candidate_id=$3
          AND status='complete' AND split='held-out' AND (gate->>'passed')::boolean
          AND baseline_id IS NOT DISTINCT FROM $4::text`, [evaluationId, agentId, versionId, agent.active])
      : await client.query("SELECT id FROM releases WHERE agent_id=$1 AND version_id=$2 LIMIT 1", [agentId, versionId]);
    if (!gate.rowCount) throw new RequestError(409, "Run a passing held-out comparison against the current release, or select a previously published version.");
    await client.query("UPDATE agents SET active_version_id=$1 WHERE id=$2", [versionId, agentId]);
    await client.query("INSERT INTO releases(agent_id,version_id,evaluation_id,actor) VALUES($1,$2,$3,$4)", [agentId, versionId, evaluationId ?? null, actor]);
  });
}

export async function claimJob(queue: Job["queue"], workerId: string) {
  const [job] = await query<Job>(`
    UPDATE jobs SET status='running',worker_id=$2,attempts=attempts+1,lease_until=now()+interval '60 seconds'
    WHERE id=(
      SELECT id FROM jobs WHERE queue=$1 AND owner IS NOT NULL AND available_at<=now()
        AND (status='queued' OR (status='running' AND lease_until<now()))
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1
    )
    RETURNING id,queue,payload,attempts,owner
  `, [queue, workerId]);
  return job;
}
