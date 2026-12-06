import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { ensureWorkspace } from "../lib/auth";
import { workspaceStore } from "../lib/connectors";
import { importSource, listSources, previewSource, sourceDetails } from "../lib/data-sources";
import { database, query } from "../lib/db";
import { templateInfo, type Version } from "../lib/domain";
import { evaluateCase } from "../lib/evaluate";
import { createGraph, resumeApproval } from "../lib/graph";
import { connectModel, disconnectModel, modelSettings, resolveModelKey, testModelConnection } from "../lib/model-connection";
import { changeRelease, createAgent, getVersion, listAgents, listDataset, listEvaluations, saveCase, saveVersion, startEvaluation } from "../lib/repository";

const demoCsv = "number,status,channel,ordered_on,gross_cents,paid\n2081,Processing,Online,2026-11-01,12500,true\n";
const data = {
  name: "Northwind",
  csv: demoCsv,
  documents: [{ title: "Exchange policy.md", text: "Exchanges for jackets are allowed for 21 days with a receipt." }],
};
const ownerA = `admin:qa-${randomUUID()}`;
const ownerB = `admin:qa-${randomUUID()}`;
await Promise.all([ensureWorkspace(ownerA), ensureWorkspace(ownerB)]);
after(() => database().end());

function version(template: Version["template"], sourceId: string): Version {
  const { prompt, tools } = templateInfo[template];
  return { id: template, agentId: template, number: 1, template, model: "fixture", prompt, tools, sourceId, createdAt: "2026-12-06" };
}

test("previews malformed files and keeps every imported source version isolated", async () => {
  assert.match(previewSource({ ...data, csv: demoCsv + "2081,Canceled,Online,2026-11-01,1,false\n" }).errors[0], /duplicate/i);
  assert.match(previewSource({ ...data, csv: "missing,columns\n" }).errors[0], /headers/i);
  const [first, other] = await Promise.all([
    importSource(ownerA, data),
    importSource(ownerB, { ...data, csv: demoCsv.replace("12500", "9900") }),
  ]);
  const updated = await importSource(ownerA, { ...data, csv: demoCsv.replace("12500", "5000") });
  assert.equal(updated.number, 2);
  assert.equal((await sourceDetails(ownerA, first.id)).rows[0].grossCents, 12500);
  assert.equal((await sourceDetails(ownerB, other.id)).rows[0].grossCents, 9900);
  assert.deepEqual((await listSources(ownerA)).map(({ id }) => id), [updated.id, first.id]);
  await assert.rejects(sourceDetails(ownerB, first.id), { status: 404 });
  assert.equal(await workspaceStore(ownerB, first.id, "workspace").lookup("2081"), null);
});

test("imported data powers all three workflows and evaluation writes use separate scopes", async () => {
  const { id } = await importSource(ownerA, { ...data, name: "Workflow checks" });
  const scope = `workspace:${ownerA}`;
  const store = workspaceStore(ownerA, id, scope);
  const op = createGraph(version("operations", id), store, new MemorySaver());
  const config = { configurable: { thread_id: randomUUID() } };
  const turn = { input: "Tag order #2081 for review.", turnId: randomUUID(), priorOrder: null, order: null, approval: null, decision: null, outcome: null };
  const first = await op.invoke(turn, config);
  assert.ok(first.approval);
  assert.deepEqual((await store.lookup("2081"))?.tags, []);

  const evalStore = workspaceStore(ownerA, id, "isolated-eval");
  const evaluated = await evaluateCase({
    id: "approval", title: "Approve imported order", template: "operations", split: "held-out", prompt: turn.input,
    decision: "approve", expected: "applied", critical: true, checks: { order: "2081" },
  }, version("operations", id), "isolated-eval", { store: evalStore });
  assert.ok(evaluated.passed, evaluated.message);
  assert.deepEqual((await store.lookup("2081"))?.tags, []);
  await assert.rejects(workspaceStore(ownerB, id, scope).tag(first.approval), { status: 404 });
  const approved = await op.invoke(resumeApproval(first.approval.id, "approve"), config);
  assert.equal(approved.outcome?.kind, "applied");

  const analytics = await createGraph(version("analytics", id), store, new MemorySaver())
    .invoke({ ...turn, input: "Report sales from 2026-11-01 to 2026-11-30." }, { configurable: { thread_id: randomUUID() } });
  assert.deepEqual(analytics.outcome?.facts?.report?.rows, [{ channel: "Online", orders: 1, grossCents: 12500 }]);

  const support = await createGraph(version("support", id), store, new MemorySaver())
    .invoke({ ...turn, input: "How long can I exchange a jacket?" }, { configurable: { thread_id: randomUUID() } });
  assert.equal(support.outcome?.facts?.citations?.[0]?.title, "Exchange policy.md");
});

test("scopes agents, releases, source-version cases and evaluations by owner", async () => {
  const { id: sourceId } = await importSource(ownerA, { ...data, name: "Private eval" });
  const agent = await createAgent(ownerA, "Private analytics", "analytics", version("analytics", sourceId));
  assert.equal(await getVersion(agent.versionId, ownerB), undefined);
  assert.deepEqual(await listAgents(ownerB), []);
  await assert.rejects(createAgent(ownerB, "Unowned source", "analytics", version("analytics", sourceId)), { status: 404 });
  await assert.rejects(saveVersion(ownerB, agent.agentId, version("analytics", sourceId)), { status: 404 });
  await assert.rejects(changeRelease(ownerB, agent.agentId, agent.versionId), { status: 404 });
  await assert.rejects(startEvaluation(ownerB, agent.agentId, agent.versionId, null, "held-out"), { status: 404 });
  const item = {
    id: randomUUID(), template: "analytics", split: "held-out", title: "Monthly sales", prompt: "Report November sales.", expected: "answer",
    decision: "approve", critical: true, checks: { grossCents: 12500 },
  } as const;
  await saveCase(ownerA, sourceId, item);
  assert.equal((await listDataset(ownerA, "analytics", "held-out", sourceId)).length, 1);
  assert.deepEqual(await listDataset(ownerB, "analytics", "held-out", sourceId), []);
  assert.deepEqual(await listEvaluations(ownerB), []);
});

test("does not expose the API key and rejects invalid, revoked and unavailable models", async (t) => {
  const configured = process.env.WORKBENCH_CREDENTIAL_KEY;
  process.env.WORKBENCH_CREDENTIAL_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (configured === undefined) delete process.env.WORKBENCH_CREDENTIAL_KEY;
    else process.env.WORKBENCH_CREDENTIAL_KEY = configured;
  });
  const key = "sk-test-workspace-only";
  let providerStatus = 401;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${key}`);
    return Response.json({ data: [{ id: "gpt-4.1-mini" }, { id: "unapproved-model" }] }, { status: providerStatus });
  });
  await assert.rejects(connectModel(ownerA, key), { status: 400 });
  assert.equal((await modelSettings(ownerA)).connected, false);
  providerStatus = 200;
  assert.deepEqual(await connectModel(ownerA, key), { enabled: true, connected: true, models: ["gpt-4.1-mini"] });
  const [encrypted] = await query<{ secret: string }>("SELECT secret FROM model_connections WHERE owner=$1", [ownerA]);
  assert.ok(!encrypted.secret.includes(key));
  assert.equal(await resolveModelKey(ownerA, "gpt-4.1-mini"), key);
  await assert.rejects(resolveModelKey(ownerA, "unapproved-model"), { status: 409 });
  await assert.rejects(resolveModelKey(ownerB, "gpt-4.1-mini"), { status: 409 });
  providerStatus = 401;
  await assert.rejects(testModelConnection(ownerA), { status: 400 });
  await disconnectModel(ownerA);
  await assert.rejects(resolveModelKey(ownerA, "gpt-4.1-mini"), { status: 409 });
});
