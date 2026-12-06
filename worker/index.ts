import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { database, query, transaction } from "../lib/db";
import { RunTree } from "langsmith/run_trees";
import { withRunTree } from "langsmith/traceable";
import { deploymentOwner } from "../lib/auth";
import { storeFor } from "../lib/connectors";
import { RequestError } from "../lib/errors";
import { resolveModelKey } from "../lib/model-connection";
import { createGraph, resumeApproval } from "../lib/graph";
import { evaluateCase, releaseGate } from "../lib/evaluate";
import { appendEvent, claimJob, getRun, getVersion, type Job } from "../lib/repository";
import type { Approval, DatasetCase, EvalResult, Outcome } from "../lib/domain";

const workerId = randomUUID();
const pool = database();
const saver = new PostgresSaver(pool);
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { stopping = true; });

async function chat(job: Job) {
  if (!("runId" in job.payload)) throw new Error("Invalid chat job.");
  const payload = job.payload;
  const run = await getRun(payload.runId, job.owner);
  if (!run) throw new Error("Conversation not found.");
  const version = await getVersion(run.versionId, job.owner);
  if (!version) throw new Error("Conversation version not found.");

  await query("UPDATE runs SET status='running',updated_at=now() WHERE id=$1", [run.id]);
  const scope = job.owner.startsWith("demo:") ? job.owner : `workspace:${job.owner}`;
  const apiKey = await resolveModelKey(job.owner, version.model);
  let eventCount = 0;
  const graph = createGraph(version, storeFor(run.backend, scope, job.owner, version.sourceId), saver, async (type, data) => {
    await appendEvent(pool, run.id, `${job.id}:${eventCount++}`, type, data);
  }, apiKey);
  const config = { configurable: { thread_id: run.id }, tags: [run.backend, version.template], metadata: { version_id: version.id, run_id: run.id, source_id: version.sourceId } };
  const snapshot = await graph.getState(config);
  let result = snapshot.values as { outcome?: Outcome | null; approval?: Approval | null; turnId?: string; decision?: string | null };

  if ("message" in payload) {
    if (result.turnId !== job.id) {
      result = await graph.invoke({ input: payload.message, turnId: job.id, order: null, approval: null, decision: null, outcome: null }, config);
    } else if (snapshot.next.length && !result.approval) {
      result = await graph.invoke(null, config);
    }
  } else if (snapshot.next.includes("await_review") && result.approval?.id === payload.approvalId) {
    result = await graph.invoke(resumeApproval(payload.approvalId, payload.decision), config);
  } else if (snapshot.next.length && result.decision) {
    result = await graph.invoke(null, config);
  }
  if (!result.approval && !result.outcome) throw new Error("The graph did not produce a response.");

  await transaction(async (client) => {
    const owned = await client.query("UPDATE jobs SET status='complete',lease_until=NULL WHERE id=$1 AND worker_id=$2 AND status='running'", [job.id, workerId]);
    if (!owned.rowCount) return;
    if (result.approval) {
      await appendEvent(client, run.id, `${job.id}:approval`, "approval", result.approval);
      await client.query("UPDATE runs SET status='approval',approval=$2,updated_at=now() WHERE id=$1", [run.id, result.approval]);
    } else {
      await appendEvent(client, run.id, `${job.id}:outcome`, "outcome", result.outcome);
      await client.query("UPDATE runs SET status='complete',approval=NULL,updated_at=now() WHERE id=$1", [run.id]);
    }
  });
}

async function evaluation(job: Job) {
  if (!("evaluationId" in job.payload)) throw new Error("Invalid evaluation job.");
  const id = job.payload.evaluationId;
  const [item] = await query<{ candidate_id: string; baseline_id: string | null; source_id: string | null; cases: DatasetCase[] }>(
    `UPDATE evaluations e SET status='running' FROM agents a WHERE e.id=$1 AND a.id=e.agent_id
      AND a.owner=$2 RETURNING e.candidate_id,e.baseline_id,e.source_id,e.cases`, [id, job.owner],
  );
  if (!item) throw new Error("Evaluation not found.");
  const versions = await Promise.all([item.candidate_id, item.baseline_id].flatMap((versionId) => versionId ? [getVersion(versionId, job.owner)] : []));
  const completed = await query<{ body: EvalResult }>("SELECT body FROM eval_results WHERE eval_id=$1", [id]);
  const results = completed.map(({ body }) => body);
  for (const version of versions) {
    if (!version) throw new Error("Evaluation version not found.");
    for (const itemCase of item.cases) {
      if (results.some(({ caseId, versionId }) => caseId === itemCase.id && versionId === version.id)) continue;
      const scope = `eval:${id}:${itemCase.id}:${version.id}`;
      const backend = item.source_id ? "workspace" : "fixture";
      const tags = item.source_id ? "source_order_tags" : "order_tags";
      const apiKey = await resolveModelKey(job.owner, version.model);
      await query(`DELETE FROM ${tags} WHERE scope=$1`, [scope]);
      try {
        const result = await evaluateCase(itemCase, version, scope, {
          store: storeFor(backend, scope, job.owner, item.source_id),
          apiKey, grade: deploymentOwner(job.owner) && !item.source_id,
        });
        await query("INSERT INTO eval_results(eval_id,case_id,version_id,body) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [id, itemCase.id, version.id, result]);
        results.push(result);
      } finally {
        await query(`DELETE FROM ${tags} WHERE scope=$1`, [scope]);
      }
    }
  }

  await transaction(async (client) => {
    const owned = await client.query("UPDATE jobs SET status='complete',lease_until=NULL WHERE id=$1 AND worker_id=$2 AND status='running'", [job.id, workerId]);
    if (owned.rowCount) await client.query("UPDATE evaluations SET status='complete',gate=$2 WHERE id=$1", [id, releaseGate(results, item.candidate_id, item.baseline_id)]);
  });
}

async function fail(job: Job, error: unknown) {
  console.error(`Job ${job.id} attempt ${job.attempts}:`, error instanceof Error ? error.name : "Unknown error");
  const terminal = error instanceof RequestError && error.status < 500;
  if (!terminal && job.attempts < 2) {
    await query("UPDATE jobs SET status='queued',available_at=now()+interval '2 seconds',lease_until=NULL,worker_id=NULL WHERE id=$1 AND worker_id=$2", [job.id, workerId]);
    return;
  }
  await transaction(async (client) => {
    const owned = await client.query("UPDATE jobs SET status='failed',lease_until=NULL WHERE id=$1 AND worker_id=$2", [job.id, workerId]);
    if (!owned.rowCount) return;
    const message = error instanceof RequestError ? error.message : "The workflow couldn’t finish. Start a new run or try again after checking the connection.";
    if ("runId" in job.payload) {
      const { runId } = job.payload;
      await appendEvent(client, runId, `${job.id}:failed`, "error", { text: message });
      await client.query("UPDATE runs SET status='failed',approval=NULL,error=$2,updated_at=now() WHERE id=$1", [runId, message]);
    } else {
      await client.query("UPDATE evaluations SET status='failed',error=$2 WHERE id=$1", [job.payload.evaluationId, message]);
    }
  });
}

async function processQueue(queue: Job["queue"]) {
  while (!stopping) {
    try {
      const job = await claimJob(queue, workerId);
      if (!job) { await pause(350); continue; }
      const heartbeat = setInterval(() => {
        query("UPDATE jobs SET lease_until=now()+interval '60 seconds' WHERE id=$1 AND worker_id=$2 AND status='running'", [job.id, workerId])
          .catch((error) => console.error("Job heartbeat failed:", error.message));
      }, 12000);
      try {
        const operation = () => queue === "chat" ? chat(job) : evaluation(job);
        if (job.owner.startsWith("demo:")) await operation();
        else await withRunTree(new RunTree({ name: "workspace-job", tracingEnabled: false }), operation);
      } catch (error) {
        await fail(job, error);
      } finally {
        clearInterval(heartbeat);
      }
    } catch (error) {
      console.error(`Queue ${queue}:`, error);
      await pause(1500);
    }
  }
}

console.log("Workbench worker online (chat and evaluation queues).");
await Promise.all([processQueue("chat"), processQueue("evaluation")]);
await pool.end();
