import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";

const base = process.env.WORKBENCH_TEST_URL ?? "http://127.0.0.1:4583";

async function capture(template, decision) {
  let cookie;
  async function api(path, body) {
    const response = await fetch(`${base}/api/${path}`, {
      method: body ? "POST" : "GET",
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(await response.text());
    cookie ??= response.headers.get("set-cookie")?.split(";")[0];
    return response.json();
  }
  const { runId } = await api("demo", { template });
  let decided = false;
  for (let i = 0; i < 70; i++) {
    const { run, events } = await api(`runs/${runId}`);
    if (run.status === "approval" && !decided) {
      await api(`runs/${runId}/decision`, { approvalId: run.approval.id, decision });
      decided = true;
    }
    if (run.status === "failed") throw new Error(run.error);
    if (run.status === "complete") {
      const message = events.find(({ type }) => type === "message").data.text;
      const outcome = events.find(({ type }) => type === "outcome").data;
      const steps = events.flatMap(({ type, data }) => {
        if (type === "step") return [data.label + (data.detail ? ` · ${data.detail}` : "")];
        if (type === "approval") return ["Request human approval"];
        return [];
      });
      if (decision) assert.equal(outcome.kind, decision === "approve" ? "applied" : "rejected");
      else assert.equal(outcome.kind, "answer");
      return { message, outcome, steps };
    }
    await pause(350);
  }
  throw new Error(`Timed out capturing ${template}`);
}

const [approve, reject, analytics, support] = await Promise.all([
  capture("operations", "approve"), capture("operations", "reject"), capture("analytics"), capture("support"),
]);
console.log(JSON.stringify({ operations: { ...approve, rejected: reject.outcome, rejectedSteps: reject.steps }, analytics, support }, null, 2));
