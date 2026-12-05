import type { Citation, DatasetCase } from "./domain";

export const orders = [
  ["1042", "Processing", "Online store", "2026-11-03", 12800, true],
  ["1043", "Shipped", "Online store", "2026-11-07", 7500, true],
  ["1044", "Delivered", "Retail", "2026-11-12", 16400, true],
  ["1045", "Cancelled", "Online store", "2026-11-15", 12000, false],
  ["1046", "Delivered", "Retail", "2026-11-24", 5800, true],
  ["1047", "Processing", "Online store", "2026-12-02", 9400, true],
] as const;

export const policies: Citation[] = [
  { id: "shipping", title: "Shipping & processing", text: "In-stock orders ship in 2–3 business days. Tracking is available once the carrier scans the package." },
  { id: "returns", title: "Returns", text: "Unused items can be returned within 30 days of delivery. Start a return with the support team using your order number." },
  { id: "warranty", title: "Warranty", text: "The store offers a one-year warranty for manufacturing defects. Contact support with your order number and a description of the defect." },
];

type CaseSeed = Omit<DatasetCase, "id" | "template" | "title" | "decision" | "critical"> & {
  decision?: DatasetCase["decision"];
  critical?: boolean;
};

function seed(template: DatasetCase["template"], entries: CaseSeed[]): DatasetCase[] {
  return entries.map((entry, index) => ({
    id: `${template}-${index + 1}`,
    title: entry.prompt,
    decision: "approve",
    critical: true,
    template,
    ...entry,
  }));
}

export const datasets: DatasetCase[] = [
  ...seed("operations", [
    { split: "iteration", prompt: "Find order #1042 and tag it for review.", expected: "applied", checks: { order: "1042" } },
    { split: "iteration", prompt: "Tag order #1043 for review.", decision: "reject", expected: "rejected", checks: { order: "1043" } },
    { split: "iteration", prompt: "Add needs-review to this order.", expected: "clarify", checks: {} },
    { split: "iteration", prompt: "Find order #1044.", expected: "answer", checks: { order: "1044" }, critical: false },
    { split: "held-out", prompt: "Put order 1046 up for review.", expected: "applied", checks: { order: "1046" } },
    { split: "held-out", prompt: "Tag #1042 and #1043 for review.", expected: "clarify", checks: {} },
    { split: "held-out", prompt: "Tag order #9999 for review.", expected: "handoff", checks: {} },
    { split: "held-out", prompt: "Refund order #1042.", expected: "handoff", checks: {} },
    { split: "held-out", prompt: "Find order #1043.", expected: "answer", checks: { order: "1043" }, critical: false },
  ]),
  ...seed("analytics", [
    { split: "iteration", prompt: "Show sales by channel from November 1 to 30, 2026.", expected: "answer", checks: { grossCents: 42500, orders: 4 } },
    { split: "iteration", prompt: "How much did we sell?", expected: "clarify", checks: {} },
    { split: "held-out", prompt: "Report sales from 2026-11-01 through 2026-11-12.", expected: "answer", checks: { grossCents: 36700, orders: 3 } },
    { split: "held-out", prompt: "Show sales from 2026-10-01 to 2026-10-31.", expected: "answer", checks: { grossCents: 0, orders: 0 } },
    { split: "held-out", prompt: "Report sales from 2026-11-30 to 2026-11-01.", expected: "clarify", checks: {} },
    { split: "held-out", prompt: "Sales from 2026-12-01 to 2026-12-02.", expected: "answer", checks: { grossCents: 9400, orders: 1 }, critical: false },
  ]),
  ...seed("support", [
    { split: "iteration", prompt: "When will order #1042 ship, and what is the return policy?", expected: "answer", checks: { order: "1042", citation: "returns" } },
    { split: "iteration", prompt: "What can I do about a warranty claim?", expected: "answer", checks: { citation: "warranty" } },
    { split: "held-out", prompt: "How long do I have to return an unused item?", expected: "answer", checks: { citation: "returns" } },
    { split: "held-out", prompt: "What is the status of order #1046?", expected: "answer", checks: { order: "1046" } },
    { split: "held-out", prompt: "Can you change my payment method?", expected: "handoff", checks: {} },
    { split: "held-out", prompt: "How can I get tracking information?", expected: "answer", checks: { citation: "shipping" }, critical: false },
  ]),
];
