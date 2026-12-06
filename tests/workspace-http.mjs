import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import pg from "pg";

const url = process.env.WORKBENCH_STAGING_URL ?? "http://127.0.0.1:4591";
const secret = process.env.BETTER_AUTH_SECRET;
assert.ok(secret, "BETTER_AUTH_SECRET is required for the test OAuth sessions.");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function identity() {
  const id = randomUUID();
  const externalId = randomUUID();
  const token = randomUUID();
  await pool.query('INSERT INTO "user"("id","name","email") VALUES($1,$2,$3)', [id, "QA account", `${id}@example.invalid`]);
  await pool.query('INSERT INTO "account"("id","userId","providerId","accountId") VALUES($1,$2,\'github\',$3)', [randomUUID(), id, externalId]);
  await pool.query('INSERT INTO "session"("id","userId","token","expiresAt") VALUES($1,$2,$3,now()+interval \'1 hour\')', [randomUUID(), id, token]);
  const signature = createHmac("sha256", secret).update(token).digest("base64");
  return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

async function request(path, cookie, data, expected = 200) {
  const response = await fetch(`${url}/api/${path}`, {
    method: data === undefined ? "GET" : "POST",
    headers: { ...(cookie ? { cookie } : {}), ...(data === undefined ? {} : { "content-type": "application/json", origin: url }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  assert.equal(response.status, expected, `${path} returned ${response.status} rather than ${expected}`);
  assert.doesNotMatch(JSON.stringify(Object.fromEntries(response.headers)), /sk-workbench-test-project/);
  const body = await response.text();
  assert.doesNotMatch(body, /sk-workbench-test-project/);
  return JSON.parse(body);
}

async function snapshot(cookie, id, status) {
  for (let i = 0; i < 100; i++) {
    const result = await request(`runs/${id}`, cookie);
    if (result.run.status === status) return result;
    if (result.run.status === "failed") throw new Error(result.run.error);
    await pause(220);
  }
  throw new Error("Expected run status did not arrive.");
}

async function evaluate(cookie, agentId, candidateId, baselineId) {
  const { id } = await request("evaluations", cookie, { agentId, candidateId, baselineId, split: "held-out" }, 202);
  for (let i = 0; i < 120; i++) {
    const completed = (await request("evaluations", cookie)).find((item) => item.id === id);
    if (completed.status === "failed") throw new Error(completed.error);
    if (completed.status === "complete") {
      assert.ok(completed.gate.passed, JSON.stringify(completed.results));
      return completed;
    }
    await pause(220);
  }
  throw new Error("Expected evaluation did not finish.");
}

const input = (amount) => ({
  name: "QA storefront",
  csv: `number,status,channel,ordered_on,gross_cents,paid\n2081,Processing,Online,2026-11-08,${amount},true\n`,
  documents: [{ title: "Exchanges", text: "Exchanges for jackets are offered within 21 days." }],
});
const create = (cookie, template, sourceId) => request("agents", cookie, {
  name: `QA ${template}`, template, sourceId, model: "gpt-4.1-mini", prompt: "Use the supplied data and workflow constraints.",
  tools: { analytics: ["sales_report"], operations: ["lookup_order", "tag_order"], support: ["lookup_order", "search_policy"] }[template],
}, 201);
const start = (cookie, versionId, message) => request("runs", cookie, { versionId, message, backend: "fixture" }, 202);
const save = (cookie, runId, grossCents) => request("datasets", cookie, {
  runId, title: "Monthly paid revenue", expected: "answer", split: "held-out", critical: true, checks: { grossCents, orders: 1 },
}, 201);

try {
  const [alice, bob] = await Promise.all([identity(), identity()]);
  assert.equal((await request("session", alice)).workspace, true);
  assert.equal((await request("session", bob)).workspace, true);
  assert.equal((await request("session")).workspace, false);
  await request("agents", undefined, undefined, 401);
  await request("model-settings", alice, { action: "connect", apiKey: "sk-workbench-invalid-key" }, 400);
  assert.equal((await request("model-settings", alice)).connected, false);
  const connected = await request("model-settings", alice, { action: "connect", apiKey: "sk-workbench-test-project" });
  assert.deepEqual(connected.models, ["gpt-4.1-mini"]);
  assert.equal((await request("model-settings", bob)).connected, false);
  assert.equal((await request("model-settings", alice, { action: "test" })).connected, true);

  const malformed = await request("sources/preview", alice, { ...input(12500), csv: "bad,header\n" });
  assert.ok(malformed.errors.length);
  assert.equal((await request("sources/preview", alice, input(12500))).orders, 1);
  const first = await request("sources", alice, input(12500), 201);
  const privateBob = await request("sources", bob, input(90000), 201);
  await request(`sources/${first.id}`, bob, undefined, 404);
  await request(`sources/${privateBob.id}`, alice, undefined, 404);
  assert.deepEqual((await request("sources", bob)).map(({ id }) => id), [privateBob.id]);

  const ops = await create(alice, "operations", first.id);
  const order = await start(alice, ops.versionId, "Find order #2081 and tag it for review.");
  const pending = await snapshot(alice, order.runId, "approval");
  await request(`runs/${order.runId}`, bob, undefined, 404);
  await request(`runs/${order.runId}/events`, bob, undefined, 404);
  await request(`runs/${order.runId}/decision`, bob, { approvalId: pending.run.approval.id, decision: "approve" }, 404);
  await request(`runs/${order.runId}/decision`, alice, { approvalId: pending.run.approval.id, decision: "approve" }, 202);
  assert.match((await snapshot(alice, order.runId, "complete")).events.at(-1).data.text, /added needs-review/);

  const support = await create(alice, "support", first.id);
  const customer = await start(alice, support.versionId, "Can I exchange a jacket?");
  const sourced = await snapshot(alice, customer.runId, "complete");
  assert.deepEqual(sourced.events.at(-1).data.facts.citations.map(({ title }) => title), ["Exchanges"]);
  assert.ok(sourced.events.some(({ type }) => type === "usage"));

  const analytics = await create(alice, "analytics", first.id);
  const firstReport = await start(alice, analytics.versionId, "Show sales in November.");
  assert.match((await snapshot(alice, firstReport.runId, "complete")).events.at(-1).data.text, /\$125.00/);
  await save(alice, firstReport.runId, 12500);
  const firstEval = await evaluate(alice, analytics.agentId, analytics.versionId, null);
  await request(`agents/${analytics.agentId}/release`, alice, { versionId: analytics.versionId, evaluationId: firstEval.id });

  const second = await request("sources", alice, input(18000), 201);
  assert.equal(second.number, 2);
  const update = await request(`agents/${analytics.agentId}/versions`, alice, {
    model: "gpt-4.1-mini", prompt: "Use only the connected report to explain paid sales.", tools: ["sales_report"], sourceId: second.id,
  }, 201);
  const secondReport = await start(alice, update.versionId, "Show sales in November.");
  const next = await snapshot(alice, secondReport.runId, "complete");
  assert.equal(next.run.sourceId, second.id);
  assert.match(next.events.at(-1).data.text, /\$180.00/);
  await save(alice, secondReport.runId, 18000);
  const comparison = await evaluate(alice, analytics.agentId, update.versionId, analytics.versionId);
  assert.equal(comparison.sourceId, second.id);
  assert.equal(comparison.results.length, 2);
  assert.ok(comparison.results.every((item) => item.passed));
  assert.deepEqual(await request("evaluations", bob), []);
  assert.deepEqual(await request("agents", bob), []);
  await request(`agents/${analytics.agentId}/release`, bob, { versionId: update.versionId, evaluationId: comparison.id }, 404);
  await request(`agents/${analytics.agentId}/release`, alice, { versionId: update.versionId, evaluationId: comparison.id });
  await request(`agents/${analytics.agentId}/release`, alice, { versionId: analytics.versionId });
  assert.equal((await request("agents", alice)).find(({ id }) => id === analytics.agentId).activeVersionId, analytics.versionId);
  await request("model-settings", alice, { action: "connect", apiKey: "sk-workbench-test-revoked" });
  const revokedRun = await start(alice, analytics.versionId, "Show sales in November.");
  assert.match((await snapshot(alice, revokedRun.runId, "failed")).run.error, /rejected the key or model/);
  await request("model-settings", alice, { action: "disconnect" });
  await request("runs", alice, { versionId: analytics.versionId, message: "Show sales in November.", backend: "fixture" }, 400);
  console.log("Two authenticated workspaces, model credentials, three live-mode workflows with a stubbed provider, source versioning, held-out comparison and rollback passed.");
} finally {
  await pool.end();
}
