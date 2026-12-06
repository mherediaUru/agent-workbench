import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { appOrigin, deploymentOwner, ensureWorkspace, oauthConfigured, workspaceOwner } from "@/lib/auth";
import { shopifyConfigured } from "@/lib/connectors";
import { query } from "@/lib/db";
import { RequestError } from "@/lib/errors";
import { connectModel, disconnectModel, modelSettings, testModelConnection, workspaceModels } from "@/lib/model-connection";
import { importSource, listSources, previewSource, sourceDetails, sourceInput } from "@/lib/data-sources";
import { templateInfo, templateSchema, versionInput, type DatasetCase, type Run } from "@/lib/domain";
import {
  changeRelease, continueRun, createAgent, getRun, getVersion, listAgents, listDataset, listEvaluations,
  listRuns, runEvents, saveCase, saveVersion, startEvaluation, startRun,
} from "@/lib/repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cookie = "workbench_demo";
const message = z.string().trim().min(2).max(1800);
const decisionInput = z.object({ approvalId: z.uuid(), decision: z.enum(["approve", "reject"]) });
const splitInput = z.enum(["iteration", "held-out"]);
const outcomeInput = z.enum(["applied", "rejected", "answer", "clarify", "handoff"]);

function guestId(request: NextRequest) {
  const id = request.cookies.get(cookie)?.value;
  return id && z.uuid().safeParse(id).success ? id : null;
}

async function requireWorkspace(request: NextRequest) {
  const owner = await workspaceOwner(request.headers);
  if (!owner) throw new RequestError(401, "Sign in to use the private workspace.");
  await ensureWorkspace(owner);
  return owner;
}

async function requireRun(request: NextRequest, id: string) {
  const guest = guestId(request);
  if (guest) {
    const owner = `demo:${guest}`;
    const run = await getRun(id, owner);
    if (run) return { run, owner };
  }
  const owner = await workspaceOwner(request.headers);
  const run = owner ? await getRun(id, owner) : undefined;
  if (!run || !owner) throw new RequestError(404, "Conversation not found.");
  return { run, owner };
}

function publicError(error: unknown) {
  if (error instanceof RequestError) return NextResponse.json({ error: error.message }, { status: error.status });
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    return NextResponse.json({ error: issue?.path.length ? `${issue.path.join(".")}: ${issue.message}` : "Check the submitted values." }, { status: 400 });
  }
  console.error("Workbench request failed:", error instanceof Error ? error.name : "Unknown error");
  return NextResponse.json({ error: "The workspace is temporarily unavailable. Try again in a moment." }, { status: 503 });
}

function checkOrigin(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (!origin) return;
  const expected = appOrigin();
  const local = request.headers.get("host");
  if ((expected && origin === new URL(expected).origin) || (!expected && new URL(origin).host === local)) return;
  throw new RequestError(403, "The request origin is invalid.");
}

async function checkModel(owner: string, model: string) {
  if (!(await workspaceModels(owner)).includes(model)) throw new RequestError(400, "Choose an available model or connect an OpenAI key.");
}

async function readJson(request: NextRequest, limit: number) {
  if (Number(request.headers.get("content-length")) > limit) throw new RequestError(413, "The request is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, "The request must be valid JSON.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let raw = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new RequestError(413, "The request is too large.");
      }
      raw += decoder.decode(value, { stream: true });
    }
    return JSON.parse(raw + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "The request must be valid JSON.");
  } finally {
    reader.releaseLock();
  }
}

function eventStream(request: NextRequest, run: Run, owner: string) {
  const last = Number(request.headers.get("last-event-id") ?? request.nextUrl.searchParams.get("after") ?? 0);
  let cursor = Number.isSafeInteger(last) && last >= 0 ? last : 0;
  const encoder = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream({
    async start(controller) {
      const until = Date.now() + 24000;
      try {
        while (!closed && !request.signal.aborted && Date.now() < until) {
          const current = await getRun(run.id, owner);
          const events = await runEvents(run.id, owner, cursor, 300);
          if (closed || request.signal.aborted) break;
          for (const entry of events) {
            controller.enqueue(encoder.encode(`id: ${entry.id}\nevent: workbench\ndata: ${JSON.stringify(entry)}\n\n`));
            cursor = entry.id;
          }
          if (events.length === 300) continue;
          if (current && ["approval", "complete", "failed"].includes(current.status)) {
            controller.enqueue(encoder.encode(`event: status\ndata: ${JSON.stringify(current)}\n\n`));
            break;
          }
          await pause(450, undefined, { signal: request.signal });
        }
      } catch (error) {
        if (!request.signal.aborted && !closed) console.warn("Streaming connection interrupted:", error instanceof Error ? error.name : "Unknown error");
      } finally {
        if (!closed) controller.close();
      }
    },
    cancel() { closed = true; },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
}

type Context = { params: Promise<{ route: string[] }> };

export async function GET(request: NextRequest, context: Context) {
  try {
    const path = (await context.params).route;
    if (path[0] === "health" && path.length === 1) {
      await query("SELECT 1 FROM agents LIMIT 1");
      return NextResponse.json({ status: "ok" });
    }
    if (path[0] === "runs" && path[1]) {
      const { run, owner } = await requireRun(request, path[1]);
      if (path[2] === "events" && path.length === 3) return eventStream(request, run, owner);
      if (path.length === 2) return NextResponse.json({ run, events: await runEvents(run.id, owner) });
    }
    if (path[0] === "session" && path.length === 1) {
      const owner = await workspaceOwner(request.headers);
      if (owner) await ensureWorkspace(owner);
      return NextResponse.json({
        workspace: Boolean(owner), github: oauthConfigured(),
        ...(owner ? { models: await workspaceModels(owner), shopify: deploymentOwner(owner) && shopifyConfigured() } : {}),
      }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const owner = await requireWorkspace(request);
    if (path[0] === "agents" && path.length === 1) return NextResponse.json(await listAgents(owner));
    if (path[0] === "runs" && path.length === 1) return NextResponse.json(await listRuns(owner));
    if (path[0] === "evaluations" && path.length === 1) return NextResponse.json(await listEvaluations(owner));
    if (path[0] === "model-settings" && path.length === 1) return NextResponse.json(await modelSettings(owner), { headers: { "Cache-Control": "private, no-store" } });
    if (path[0] === "sources" && path.length === 1) return NextResponse.json(await listSources(owner));
    if (path[0] === "sources" && path.length === 2) return NextResponse.json(await sourceDetails(owner, z.uuid().parse(path[1])));
    if (path[0] === "datasets" && path.length === 1) {
      const template = templateSchema.parse(request.nextUrl.searchParams.get("template"));
      const split = splitInput.parse(request.nextUrl.searchParams.get("split") ?? "iteration");
      const sourceId = z.uuid().nullable().parse(request.nextUrl.searchParams.get("sourceId"));
      const dataset = await listDataset(owner, template, split, sourceId);
      return NextResponse.json(split === "iteration" ? { count: dataset.length, cases: dataset } : { count: dataset.length, cases: [] });
    }
    throw new RequestError(404, "Page not found.");
  } catch (error) {
    return publicError(error);
  }
}

export async function POST(request: NextRequest, context: Context) {
  try {
    checkOrigin(request);
    const path = (await context.params).route;
    // Authenticate before accepting a larger import body.
    if (path[0] === "sources" && path.length <= 2) {
      const owner = await requireWorkspace(request);
      const input = sourceInput.parse(await readJson(request, 2_000_000));
      if (path[1] === "preview") return NextResponse.json(previewSource(input));
      if (path.length === 1) return NextResponse.json(await importSource(owner, input), { status: 201 });
      throw new RequestError(404, "Page not found.");
    }
    const body = await readJson(request, 18000);

    if (path[0] === "demo" && path.length === 1) {
      const { template } = z.object({ template: templateSchema }).parse(body);
      const id = guestId(request) ?? randomUUID();
      const [agent] = await query<{ active_version_id: string }>("SELECT active_version_id FROM agents WHERE id=$1 AND builtin", [`demo-${template}`]);
      if (!agent) throw new RequestError(503, "The demo is being initialized.");
      const runId = await startRun({ owner: `demo:${id}`, versionId: agent.active_version_id, message: templateInfo[template].sample, backend: "fixture", guest: true });
      const response = NextResponse.json({ runId }, { status: 202 });
      response.cookies.set(cookie, id, {
        httpOnly: true, sameSite: "lax", secure: (appOrigin() ?? request.nextUrl.protocol).startsWith("https:"),
        maxAge: 86400, path: "/",
      });
      return response;
    }

    if (path[0] === "runs" && path[1] && path.length === 3) {
      const { run, owner } = await requireRun(request, path[1]);
      if (path[2] === "decision") await continueRun(owner, run.id, decisionInput.parse(body));
      else if (path[2] === "messages") await continueRun(owner, run.id, z.object({ message }).parse(body));
      else throw new RequestError(404, "Page not found.");
      return NextResponse.json({ runId: run.id }, { status: 202 });
    }

    const owner = await requireWorkspace(request);
    if (path[0] === "model-settings" && path.length === 1) {
      const input = z.discriminatedUnion("action", [
        z.object({ action: z.literal("connect"), apiKey: z.string().trim().regex(/^sk-[A-Za-z0-9_-]{12,450}$/) }),
        z.object({ action: z.literal("test") }),
        z.object({ action: z.literal("disconnect") }),
      ]).parse(body);
      if (input.action === "connect") return NextResponse.json(await connectModel(owner, input.apiKey));
      if (input.action === "test") return NextResponse.json(await testModelConnection(owner));
      return NextResponse.json(await disconnectModel(owner));
    }
    if (path[0] === "runs" && path.length === 1) {
      const input = z.object({ versionId: z.uuid(), message, backend: z.enum(["fixture", "shopify"]) }).parse(body);
      const version = await getVersion(input.versionId, owner);
      if (!version) throw new RequestError(404, "Version not found.");
      await checkModel(owner, version.model);
      if (input.backend === "shopify" && (version.sourceId || version.template !== "operations" || !deploymentOwner(owner) || !shopifyConfigured())) {
        throw new RequestError(400, "The Shopify development store is not available for this agent.");
      }
      const runId = await startRun({ ...input, backend: version.sourceId ? "workspace" : input.backend, owner, guest: false });
      return NextResponse.json({ runId }, { status: 202 });
    }
    if (path[0] === "agents" && path.length === 1) {
      const { name, template, ...config } = versionInput.extend({ name: z.string().trim().min(2).max(70), template: templateSchema }).parse(body);
      await checkModel(owner, config.model);
      return NextResponse.json(await createAgent(owner, name, template, config), { status: 201 });
    }
    if (path[0] === "agents" && path[1] && path[2] === "versions" && path.length === 3) {
      const config = versionInput.parse(body);
      await checkModel(owner, config.model);
      return NextResponse.json({ versionId: await saveVersion(owner, path[1], config) }, { status: 201 });
    }
    if (path[0] === "agents" && path[1] && path[2] === "release" && path.length === 3) {
      const { versionId, evaluationId } = z.object({ versionId: z.uuid(), evaluationId: z.uuid().optional() }).parse(body);
      await changeRelease(owner, path[1], versionId, evaluationId);
      return NextResponse.json({ versionId });
    }
    if (path[0] === "evaluations" && path.length === 1) {
      const input = z.object({ agentId: z.uuid(), candidateId: z.uuid(), baselineId: z.uuid().nullish(), split: splitInput }).parse(body);
      const id = await startEvaluation(owner, input.agentId, input.candidateId, input.baselineId ?? null, input.split);
      return NextResponse.json({ id }, { status: 202 });
    }
    if (path[0] === "datasets" && path.length === 1) {
      const input = z.object({
        runId: z.uuid(), title: z.string().trim().min(3).max(120), expected: outcomeInput, split: splitInput.default("iteration"),
        decision: z.enum(["approve", "reject"]).default("approve"), critical: z.boolean(),
        checks: z.object({ order: z.string().regex(/^\d{4,10}$/).optional(), citation: z.string().regex(/^[a-z0-9-]{1,72}$/).optional(), grossCents: z.number().int().nonnegative().optional(), orders: z.number().int().nonnegative().optional() }),
      }).parse(body);
      const run = await getRun(input.runId, owner);
      if (!run || run.status !== "complete") throw new RequestError(400, "Finish the run before saving a case.");
      const inputs = await query<{ text: string }>(`SELECT data->>'text' AS text FROM run_events WHERE run_id=$1 AND type='message' ORDER BY id LIMIT 2`, [run.id]);
      if (inputs.length !== 1) throw new RequestError(400, "Run the case as a single prompt before saving it.");
      const [firstMessage] = inputs;
      const item: DatasetCase = {
        id: randomUUID(), template: run.template, split: input.split, title: input.title,
        prompt: firstMessage.text, decision: input.decision, expected: input.expected, critical: input.critical, checks: input.checks,
      };
      await saveCase(owner, run.sourceId, item);
      return NextResponse.json({ id: item.id }, { status: 201 });
    }
    throw new RequestError(404, "Page not found.");
  } catch (error) {
    return publicError(error);
  }
}
