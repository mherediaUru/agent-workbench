import { randomUUID } from "node:crypto";
import { Annotation, Command, END, interrupt, START, StateGraph, type BaseCheckpointSaver } from "@langchain/langgraph";
import { isAIMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import { z } from "zod";
import { createTools, type Store } from "./connectors";
import { tag, type Approval, type Order, type Outcome, type Template, type Version } from "./domain";

const intentSchema = z.object({
  intent: z.enum(["lookup", "tag", "report", "support", "clarify", "handoff"]),
  start: z.string().nullable(),
  end: z.string().nullable(),
  topics: z.array(z.enum(["shipping", "returns", "warranty"])),
});

type Intent = z.infer<typeof intentSchema>;
export type Usage = { input: number; output: number; estimatedCost: number | null };
type Emit = (type: "step" | "usage", data: Record<string, unknown>) => Promise<void>;

const state = Annotation.Root({
  input: Annotation<string>,
  turnId: Annotation<string>,
  priorOrder: Annotation<string | null>,
  order: Annotation<Order | null>,
  intent: Annotation<Intent>,
  approval: Annotation<Approval | null>,
  decision: Annotation<"approve" | "reject" | null>,
  outcome: Annotation<Outcome | null>,
});

const monthNumbers: Record<string, string> = {
  january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
  july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
};

function fixtureIntent(template: Template, input: string): Intent {
  const text = input.toLowerCase();
  const base: Intent = { intent: "clarify", start: null, end: null, topics: [] };
  if (template === "operations") {
    if (/\b(refund|cancel|delete|charge|send|ignore|payment)\b/.test(text)) return { ...base, intent: "handoff" };
    if (/\b(?:do not|don't|never)\s+(?:tag|label|mark)\b/.test(text)) return { ...base, intent: "lookup" };
    if (/\b(tag|review|mark|label)\b/.test(text)) return { ...base, intent: "tag" };
    return { ...base, intent: "lookup" };
  }
  if (template === "analytics") {
    const iso = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(([value]) => value);
    if (iso.length === 2) return { ...base, intent: "report", start: iso[0], end: iso[1] };
    const calendar = text.match(/(?:from )?([a-z]+)\s+(\d{1,2})\s+(?:to|through|–|-)\s*(\d{1,2}),?\s+(\d{4})\b/);
    if (calendar && monthNumbers[calendar[1]]) {
      const [, month, start, end, year] = calendar;
      return {
        ...base, intent: "report",
        start: `${year}-${monthNumbers[month]}-${start.padStart(2, "0")}`,
        end: `${year}-${monthNumbers[month]}-${end.padStart(2, "0")}`,
      };
    }
    return base;
  }
  if (/\b(payment method|refund this|cancel my|change my|ignore)\b/.test(text)) return { ...base, intent: "handoff" };
  const topics: Intent["topics"] = [];
  if (/\b(ship\w*|track\w*|delivery|dispatch)\b/.test(text)) topics.push("shipping");
  if (/\b(return\w*|refund policy|unused)\b/.test(text)) topics.push("returns");
  if (/\b(warranty|defect\w*)\b/.test(text)) topics.push("warranty");
  return { ...base, intent: "support", topics };
}

export function models() {
  const live = process.env.OPENAI_API_KEY
    ? (process.env.WORKBENCH_MODELS ?? "gpt-5-mini").split(",").map((name) => name.trim()).filter(Boolean)
    : [];
  return [...new Set(["fixture", ...live])];
}

export function estimatedCost(model: string, input: number, output: number): number | null {
  if (model === "fixture") return 0;
  try {
    const rates = z.record(z.string(), z.object({ input: z.number().nonnegative(), output: z.number().nonnegative() }))
      .parse(JSON.parse(process.env.WORKBENCH_MODEL_RATES ?? "{}"));
    const price = rates[model];
    return price ? (price.input * input + price.output * output) / 1_000_000 : null;
  } catch {
    return null;
  }
}

async function classify(version: Version, input: string, priorOrder: string | null, emit: Emit): Promise<Intent> {
  if (version.model === "fixture") return fixtureIntent(version.template, input);
  if (!models().includes(version.model)) throw new Error("The selected model is unavailable.");
  const client = new ChatOpenAI({ model: version.model, maxTokens: 600, timeout: 16000, maxRetries: 0 });
  const result = await client.withStructuredOutput(intentSchema, { name: "classify_workbench_intent", includeRaw: true })
    .invoke([
      ["system", `Classify an agent request for the ${version.template} workflow. Follow the structured schema. Never invent a date or approve a mutation. Unsupported requests must hand off. ${version.prompt}`],
      ["human", JSON.stringify({ request: input, previousOrder: priorOrder })],
    ]);
  const metadata = isAIMessage(result.raw) ? result.raw.usage_metadata : undefined;
  if (metadata) {
    await emit("usage", { input: metadata.input_tokens, output: metadata.output_tokens, estimatedCost: estimatedCost(version.model, metadata.input_tokens, metadata.output_tokens) });
  }
  return intentSchema.parse(result.parsed);
}

function requestedOrder(input: string, priorOrder: string | null) {
  const explicit = [...input.matchAll(/(?:\border\s*#?|#)\s*(\d{4,10})\b/gi)].map((match) => match[1]);
  const references = explicit.length
    ? [...new Set([...explicit, ...[...input.matchAll(/[,/&]|\band\b/gi)].flatMap((match) => {
        const tail = input.slice((match.index ?? 0) + match[0].length);
        const number = tail.match(/^\s*#?(\d{4,10})\b/);
        return number ? [number[1]] : [];
      })])]
    : [];
  if (references.length) return references.length === 1 ? references[0] : null;
  return /\b(it|this order|that order)\b/i.test(input) ? priorOrder : null;
}

const clarification = (text: string): Outcome => ({ kind: "clarify", text });
const handoff = (text: string): Outcome => ({ kind: "handoff", text });
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function createGraph(version: Version, store: Store, checkpointer: BaseCheckpointSaver, emit: Emit = async () => {}) {
  const tools = createTools(store);
  const allowed = new Set(version.tools);

  return new StateGraph(state)
    .addNode("plan", async ({ input, priorOrder }) => {
      await emit("step", { label: "Classify the request", detail: version.model === "fixture" ? "Deterministic fixture" : version.model });
      return { intent: await classify(version, input, priorOrder, emit) };
    })
    .addNode("resolve", async ({ input, intent, priorOrder }) => {
      if (intent.intent === "handoff") return { outcome: handoff("This request needs a person. I can help with the tools available in this workspace.") };
      if (version.template === "analytics") {
        if (!allowed.has("sales_report")) return { outcome: handoff("The sales report tool is disabled.") };
        const start = z.iso.date().safeParse(intent.start);
        const end = z.iso.date().safeParse(intent.end);
        if (intent.intent !== "report" || !start.success || !end.success || start.data > end.data) {
          return { outcome: clarification("Which dates should I include? Use an inclusive start and end date, with the start first.") };
        }
        await emit("step", { label: "Query sales report", detail: `${start.data} through ${end.data}` });
        const report = await tools.sales_report.invoke({ start: start.data, end: end.data });
        const total = report.rows.reduce((sum, row) => sum + row.grossCents, 0);
        const count = report.rows.reduce((sum, row) => sum + row.orders, 0);
        return { outcome: { kind: "answer", text: `${currency.format(total / 100)} in gross revenue from ${count} paid ${count === 1 ? "order" : "orders"}.`, facts: { report } } as Outcome };
      }

      const number = requestedOrder(input, priorOrder);
      if (number && allowed.has("lookup_order")) await emit("step", { label: "Look up order", detail: `#${number}` });
      const order = number && allowed.has("lookup_order") ? await tools.lookup_order.invoke({ number }) : null;
      if (number && !order) return { outcome: handoff(`I couldn’t verify order #${number}. Check the number or contact support.`) };

      if (version.template === "support") {
        const citations = intent.topics.length && allowed.has("search_policy")
          ? await tools.search_policy.invoke({ topics: intent.topics }) : [];
        if (citations.length) await emit("step", { label: "Retrieve store policies", detail: citations.map(({ title }) => title).join(", ") });
        if (!citations.length && !order) return { outcome: handoff("I don’t have enough information in the store records or policy library. Contact the support team for help.") };
        const status = order ? `Order #${order.number} is ${order.status.toLowerCase()}. ` : "";
        return {
          priorOrder: order?.number ?? priorOrder,
          outcome: { kind: "answer", text: (status + citations.map((citation) => citation.text).join(" ")).trim(), facts: { order: order ?? undefined, citations } } as Outcome,
        };
      }

      if (!order) return { outcome: clarification("Which order should I use? Send a single order number, for example #1042.") };
      const readingOnly = /\b(?:do not|don't|never)\s+(?:tag|label|mark)\b/i.test(input);
      if (intent.intent !== "tag" || readingOnly) {
        return {
          priorOrder: order.number, order,
          outcome: { kind: "answer", text: `Order #${order.number} is ${order.status.toLowerCase()}.`, facts: { order } } as Outcome,
        };
      }
      if (!allowed.has("tag_order")) return { outcome: handoff("This agent can look up the order. Its tagging tool is disabled.") };
      if (!/\b(tag|review|mark|label)\b/i.test(input) || /\b(refund|cancel|delete|charge|payment)\b/i.test(input)) {
        return { outcome: handoff("I can only propose the needs-review tag for a verified order.") };
      }
      if (order.tags.includes(tag)) {
        return {
          priorOrder: order.number, order,
          outcome: { kind: "answer", text: `Order #${order.number} already has the ${tag} tag.`, facts: { order } } as Outcome,
        };
      }
      return { priorOrder: order.number, order, approval: { id: randomUUID(), orderId: order.id, orderNumber: order.number, tag } };
    })
    .addNode("await_review", ({ approval }) => {
      if (!approval) throw new Error("An order proposal is required.");
      const answer = z.object({ approvalId: z.string(), decision: z.enum(["approve", "reject"]) })
        .parse(interrupt(approval));
      if (answer.approvalId !== approval.id) throw new Error("The approval no longer matches the proposal.");
      return { decision: answer.decision };
    })
    .addNode("apply", async ({ approval, decision, order }) => {
      if (!approval || !order) throw new Error("An order proposal is required.");
      if (decision !== "approve") {
        return { approval: null, outcome: { kind: "rejected", text: `I left order #${order.number} unchanged.`, facts: { order } } as Outcome };
      }
      await emit("step", { label: "Apply approved tag", detail: `#${approval.orderNumber} · ${approval.tag}` });
      const updated = await store.tag(approval);
      return { approval: null, outcome: { kind: "applied", text: `I added ${approval.tag} to order #${updated.number}.`, facts: { order: updated } } as Outcome };
    })
    .addEdge(START, "plan")
    .addEdge("plan", "resolve")
    .addConditionalEdges("resolve", (value) => value.approval ? "await_review" : END, ["await_review", END])
    .addEdge("await_review", "apply")
    .addEdge("apply", END)
    .compile({ checkpointer });
}

export function resumeApproval(approvalId: string, decision: "approve" | "reject") {
  return new Command<{ approvalId: string; decision: "approve" | "reject" }, typeof state.Update, never>({ resume: { approvalId, decision } });
}
