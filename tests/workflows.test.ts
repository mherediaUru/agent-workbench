import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import { fixtureStore } from "../lib/connectors";
import { database, query } from "../lib/db";
import { tag, templateInfo, type EvalResult, type Template, type Version } from "../lib/domain";
import { evaluateCase, releaseGate } from "../lib/evaluate";
import { datasets } from "../lib/fixtures";
import { createGraph, resumeApproval } from "../lib/graph";

function version(template: Template): Version {
  return { ...templateInfo[template], id: `${template}-v1`, number: 1, agentId: template, template, model: "fixture", sourceId: null, createdAt: "2026-12-05" };
}

after(() => database().end());

for (const item of datasets) {
  test(`${item.id}: ${item.prompt}`, async () => {
    const scope = `test:${randomUUID()}`;
    try {
      const result = await evaluateCase(item, version(item.template), scope);
      assert.equal(result.passed, true, result.message);
    } finally {
      await query("DELETE FROM order_tags WHERE scope=$1", [scope]);
    }
  });
}

test("pauses, persists, resumes with the exact approval, then applies idempotently", async () => {
  const scope = `test:${randomUUID()}`;
  const saver = new MemorySaver();
  const store = fixtureStore(scope);
  const input = { input: "Tag order #1042 for review.", turnId: scope, priorOrder: null, order: null, approval: null, decision: null, outcome: null };
  const config = { configurable: { thread_id: scope } };
  try {
    const first = await createGraph(version("operations"), store, saver).invoke(input, config);
    assert.ok(first.approval);
    assert.deepEqual((await store.lookup("1042"))?.tags, []);
    const graph = createGraph(version("operations"), store, saver);
    const final = await graph.invoke(resumeApproval(first.approval.id, "approve"), config);
    assert.equal(final.outcome?.kind, "applied");
    await store.tag(first.approval);
    assert.deepEqual((await store.lookup("1042"))?.tags, [tag]);
  } finally {
    await query("DELETE FROM order_tags WHERE scope=$1", [scope]);
  }
});

test("blocks an aggregate passing score when a critical check fails", () => {
  const result = { caseId: "approval", versionId: "candidate", passed: false, critical: true, milliseconds: 1 } as EvalResult;
  assert.deepEqual(releaseGate([result], "candidate", null), { passed: false, criticalPassed: false, score: 1, baselineScore: null });
});

test("blocks publishing a candidate that trails its baseline", () => {
  const result = { caseId: "case", passed: true, critical: false, milliseconds: 1 } as EvalResult;
  const gate = releaseGate([{ ...result, versionId: "baseline" }, { ...result, versionId: "candidate", passed: false }], "candidate", "baseline");
  assert.equal(gate.passed, false);
  assert.equal(gate.baselineScore, 1);
});
