import { z } from "zod";

export const templates = ["operations", "analytics", "support"] as const;
export const templateSchema = z.enum(templates);
export type Template = z.infer<typeof templateSchema>;

export const templateInfo = {
  operations: {
    label: "Order operations",
    description: "Look up orders and propose changes for approval.",
    prompt: "Resolve the exact order before proposing a change. Ask for an order number if it is missing. Only offer the needs-review tag. Explain what will change before asking for approval.",
    tools: ["lookup_order", "tag_order"],
    sample: "Find order #1042 and tag it for review.",
  },
  analytics: {
    label: "Commerce analytics",
    description: "Report on paid orders and gross revenue.",
    prompt: "Use only the report tool. Report paid order count and gross revenue in USD over the requested dates, with a breakdown by channel. Ask for a date range when it is missing.",
    tools: ["sales_report"],
    sample: "Show sales by channel from November 1 to 30, 2026.",
  },
  support: {
    label: "Customer support",
    description: "Answer with policy citations and order status.",
    prompt: "Use the order tool and the policy library as applicable. Cite the policies that support the answer. Offer a handoff if the request is unsupported or the information is missing.",
    tools: ["lookup_order", "search_policy"],
    sample: "When will order #1042 ship, and what is the return policy?",
  },
} satisfies Record<Template, { label: string; description: string; prompt: string; tools: string[]; sample: string }>;

export const versionInput = z.object({
  prompt: z.string().trim().min(12).max(5000),
  model: z.string().trim().min(1).max(100),
  tools: z.array(z.string()).min(1).max(4),
  sourceId: z.uuid().nullable().default(null),
});

export type Version = z.infer<typeof versionInput> & {
  id: string;
  agentId: string;
  number: number;
  template: Template;
  createdAt: string;
};

export type Agent = {
  id: string;
  name: string;
  template: Template;
  activeVersionId: string | null;
  publishedVersionIds: string[];
  versions: Version[];
};

export const tag = "needs-review";

export type Order = {
  id: string;
  number: string;
  status: string;
  channel: string;
  tags: string[];
};

export type Approval = { id: string; orderId: string; orderNumber: string; tag: typeof tag };
export type Citation = { id: string; title: string; text: string };
export type Report = {
  start: string;
  end: string;
  rows: { channel: string; orders: number; grossCents: number }[];
};

export type Outcome = {
  kind: "answer" | "clarify" | "handoff" | "applied" | "rejected";
  text: string;
  facts?: { order?: Order; report?: Report; citations?: Citation[] };
};

export type RunStatus = "queued" | "running" | "approval" | "complete" | "failed";
export type Backend = "fixture" | "shopify" | "workspace";
export type Run = {
  id: string;
  versionId: string;
  versionNumber: number;
  template: Template;
  agentName: string;
  model: string;
  backend: Backend;
  sourceId: string | null;
  sourceName: string | null;
  sourceNumber: number | null;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  approval: Approval | null;
  error: string | null;
};

export type RunEvent = {
  id: number;
  type: "message" | "step" | "approval" | "outcome" | "error" | "decision" | "usage";
  data: Record<string, unknown>;
  createdAt: string;
};

export type DatasetCase = {
  id: string;
  template: Template;
  split: "iteration" | "held-out";
  title: string;
  prompt: string;
  decision: "approve" | "reject";
  expected: "applied" | "rejected" | "answer" | "clarify" | "handoff";
  critical: boolean;
  checks: { order?: string; citation?: string; grossCents?: number; orders?: number };
  failureReference?: string;
};

export type EvalResult = {
  caseId: string;
  versionId: string;
  passed: boolean;
  critical: boolean;
  message: string;
  actual: string;
  milliseconds: number;
  tokens: number;
  estimatedCost: number | null;
  judge: { score: number; reason: string; model: string } | null;
};

export type Evaluation = {
  id: string;
  agentId: string;
  candidateId: string;
  baselineId: string | null;
  sourceId: string | null;
  split: DatasetCase["split"];
  status: "queued" | "running" | "complete" | "failed";
  createdAt: string;
  results: EvalResult[];
  gate: { passed: boolean; criticalPassed: boolean; score: number; baselineScore: number | null } | null;
  error: string | null;
};

export type DataSource = {
  id: string;
  name: string;
  number: number;
  orders: number;
  documents: number;
  createdAt: string;
};

export type SourcePreview = {
  orders: number;
  documents: number;
  rows: { number: string; status: string; channel: string; orderedOn: string; grossCents: number; paid: boolean }[];
  titles: string[];
  errors: string[];
};

export type ModelSettings = {
  enabled: boolean;
  connected: boolean;
  models: string[];
};
