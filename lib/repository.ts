import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { query, transaction } from "./db";
import { templateInfo, type Agent, type Approval, type Backend, type DatasetCase, type Evaluation, type Run, type RunEvent, type Template, type Version } from "./domain";

export class RequestError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const versionFields = `v.id,v.agent_id AS "agentId",v.number,v.prompt,v.model,v.tools,v.created_at AS "createdAt",a.template`;
const runFields = `r.id,r.version_id AS "versionId",v.number AS "versionNumber",a.name AS "agentName",
  a.template,v.model,r.backend,r.status,r.created_at AS "createdAt",r.updated_at AS "updatedAt",r.approval,r.error`;
const runJoin = "FROM runs r JOIN versions v ON v.id=r.version_id JOIN agents a ON a.id=v.agent_id";

export async function getVersion(id: string) {
  const [version] = await query<Version>(`SELECT ${versionFields} FROM versions v JOIN agents a ON a.id=v.agent_id WHERE v.id=$1`, [id]);
  return version;
}

export async function listAgents() {
  const [agents, versions] = await Promise.all([
    query<Omit<Agent, "versions">>(`SELECT a.id,a.name,a.template,a.active_version_id AS "activeVersionId",
      COALESCE((SELECT array_agg(DISTINCT r.version_id) FROM releases r WHERE r.agent_id=a.id), '{}') AS "publishedVersionIds"
      FROM agents a WHERE NOT a.builtin ORDER BY a.created_at DESC`),
    query<Version>(`SELECT ${versionFields} FROM versions v JOIN agents a ON a.id=v.agent_id WHERE NOT a.builtin ORDER BY v.number DESC`),
  ]);
  return agents.map((agent) => ({ ...agent, versions: versions.filter(({ agentId }) => agentId === agent.id) }));
}

type NewVersion = Pick<Version, "prompt" | "model" | "tools">;

async function insertVersion(client: PoolClient, agentId: string, config: NewVersion, template: Template) {
  const allowed = new Set(templateInfo[template].tools);
  if (config.tools.some((name) => !allowed.has(name))) throw new RequestError(400, "Choose tools from the selected template.");
  const next = await client.query<{ number: number }>("SELECT COALESCE(max(number),0)+1 AS number FROM versions WHERE agent_id=$1", [agentId]);
  const id = randomUUID();
  await client.query("INSERT INTO versions (id,agent_id,number,prompt,model,tools) VALUES($1,$2,$3,$4,$5,$6)", [id, agentId, next.rows[0].number, config.prompt, config.model, [...new Set(config.tools)]]);
  return id;
}

export async function createAgent(name: string, template: Template, config: NewVersion) {
  const id = randomUUID();
  const versionId = await transaction(async (client) => {
    await client.query("INSERT INTO agents (id,name,template) VALUES($1,$2,$3)", [id, name, template]);
    return insertVersion(client, id, config, template);
  });
  return { agentId: id, versionId };
}

export async function saveVersion(agentId: string, config: NewVersion) {
  return transaction(async (client) => {
    const { rows: [agent] } = await client.query<{ template: Template }>("SELECT template FROM agents WHERE id=$1 AND NOT builtin FOR UPDATE", [agentId]);
    if (!agent) throw new RequestError(404, "Agent not found.");
    return insertVersion(client, agentId, config, agent.template);
  });
}

type ChatJob =
  | { runId: string; message: string }
  | { runId: string; approvalId: string; decision: "approve" | "reject" };

export type Job = {
  id: string;
  queue: "chat" | "evaluation";
  payload: ChatJob | { evaluationId: string };
  attempts: number;
};

async function enqueue(client: PoolClient, queue: Job["queue"], payload: Job["payload"]) {
  const id = randomUUID();
  await client.query("INSERT INTO jobs (id,queue,payload) VALUES($1,$2,$3)", [id, queue, payload]);
  return id;
}

export async function appendEvent(client: Pick<PoolClient, "query">, runId: string, key: string, type: RunEvent["type"], data: unknown) {
  await client.query("INSERT INTO run_events (run_id,event_key,type,data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [runId, key, type, JSON.stringify(data)]);
}

export async function getRun(id: string, owner?: string) {
  const [run] = await query<Run>(`SELECT ${runFields} ${runJoin} WHERE r.id=$1 AND ($2::text IS NULL OR r.owner=$2)`, [id, owner ?? null]);
  return run;
}

export function listRuns(owner: string) {
  return query<Run>(`SELECT ${runFields} ${runJoin} WHERE r.owner=$1 ORDER BY r.created_at DESC LIMIT 60`, [owner]);
}

export function runEvents(id: string, after = 0, limit = 400) {
  return query<RunEvent>(`SELECT id::float8 AS id,type,data,created_at AS "createdAt" FROM run_events WHERE run_id=$1 AND id>$2 ORDER BY id LIMIT $3`, [id, after, limit]);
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
    const job = await enqueue(client, "chat", { runId, message: input.message });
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
    const job = await enqueue(client, "chat", { runId, ...input });
    if ("message" in input) await appendEvent(client, runId, `${job}:message`, "message", { text: input.message });
    else await appendEvent(client, runId, `${job}:decision`, "decision", input);
    await client.query("UPDATE runs SET status='queued',approval=NULL,error=NULL,updated_at=now() WHERE id=$1", [runId]);
  });
}

export function listDataset(template: Template, split: DatasetCase["split"]) {
  return query<{ body: DatasetCase }>("SELECT body FROM datasets WHERE template=$1 AND split=$2 ORDER BY created_at,id", [template, split])
    .then((rows) => rows.map(({ body }) => body));
}

export async function saveCase(body: DatasetCase) {
  await query("INSERT INTO datasets(id,template,split,body) VALUES($1,$2,$3,$4)", [body.id, body.template, body.split, body]);
}

export function startEvaluation(agentId: string, candidateId: string, requestedBaselineId: string | null, split: DatasetCase["split"]) {
  return transaction(async (client) => {
    const { rows: [agent] } = await client.query<{ template: Template; active: string | null }>(
      "SELECT template,active_version_id AS active FROM agents WHERE id=$1 AND NOT builtin", [agentId],
    );
    if (!agent) throw new RequestError(404, "Agent not found.");
    const baselineId = split === "held-out" ? agent.active : requestedBaselineId ?? agent.active;
    const { rows: versions } = await client.query<{ id: string }>("SELECT id FROM versions WHERE agent_id=$1 AND id=ANY($2::text[])", [agentId, [candidateId, baselineId].filter(Boolean)]);
    if (!versions.some(({ id }) => id === candidateId) || (baselineId && !versions.some(({ id }) => id === baselineId))) {
      throw new RequestError(400, "Choose versions from this agent.");
    }
    if (baselineId === candidateId) throw new RequestError(400, "Choose a candidate different from the baseline.");
    const { rows } = await client.query<{ body: DatasetCase }>("SELECT body FROM datasets WHERE template=$1 AND split=$2 ORDER BY id", [agent.template, split]);
    if (!rows.length) throw new RequestError(400, "The selected dataset has no cases.");
    const id = randomUUID();
    await client.query("INSERT INTO evaluations(id,agent_id,candidate_id,baseline_id,split,cases) VALUES($1,$2,$3,$4,$5,$6)", [id, agentId, candidateId, baselineId, split, JSON.stringify(rows.map(({ body }) => body))]);
    await enqueue(client, "evaluation", { evaluationId: id });
    return id;
  });
}

export function listEvaluations() {
  return query<Evaluation>(`
    SELECT e.id,e.agent_id AS "agentId",e.candidate_id AS "candidateId",e.baseline_id AS "baselineId",e.split,e.status,e.gate,e.error,e.created_at AS "createdAt",
      COALESCE((SELECT jsonb_agg(r.body ORDER BY r.case_id,r.version_id) FROM eval_results r WHERE r.eval_id=e.id),'[]') AS results
    FROM evaluations e ORDER BY e.created_at DESC LIMIT 50
  `);
}

export function changeRelease(actor: string, agentId: string, versionId: string, evaluationId?: string) {
  return transaction(async (client) => {
    const { rows: [agent] } = await client.query<{ active: string | null }>(
      "SELECT active_version_id AS active FROM agents WHERE id=$1 AND NOT builtin FOR UPDATE", [agentId],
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
      SELECT id FROM jobs WHERE queue=$1 AND available_at<=now()
        AND (status='queued' OR (status='running' AND lease_until<now()))
      ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1
    )
    RETURNING id,queue,payload,attempts
  `, [queue, workerId]);
  return job;
}
