import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { z } from "zod";
import { query, transaction } from "./db";
import type { DataSource, SourcePreview } from "./domain";
import { RequestError } from "./errors";

export const orderHeaders = ["number", "status", "channel", "ordered_on", "gross_cents", "paid"] as const;
export const sourceInput = z.object({
  name: z.string().trim().min(2).max(70),
  csv: z.string().max(1_000_000).default(""),
  documents: z.array(z.object({ title: z.string().trim().min(1).max(120), text: z.string().trim().min(1).max(128_000) })).max(6).default([]),
});
type SourceInput = z.infer<typeof sourceInput>;
type SourceOrder = SourcePreview["rows"][number];

const orderRow = z.tuple([
  z.string().regex(/^\d{4,10}$/),
  z.string().min(1).max(80),
  z.string().min(1).max(80),
  z.iso.date(),
  z.string().regex(/^\d{1,9}$/),
  z.enum(["true", "false"]),
]);

function inspect(input: SourceInput) {
  const rows: SourceOrder[] = [];
  const errors: string[] = [];
  const addError = (message: string) => { if (errors.length < 20) errors.push(message); };
  if (input.csv.trim()) {
    try {
      const [header, ...orders] = parse(input.csv, { bom: true, skip_empty_lines: true, trim: true, relax_column_count: true, max_record_size: 4000 }) as string[][];
      if (!header || header.join(",") !== orderHeaders.join(",")) {
        addError(`CSV headers must be: ${orderHeaders.join(", ")}.`);
      } else if (orders.length > 10000) {
        addError("Import up to 10,000 orders per source version.");
      } else if (!orders.length) {
        addError("The CSV contains headers but no orders.");
      } else {
        const numbers = new Set<string>();
        orders.forEach((row, index) => {
          const parsed = orderRow.safeParse(row);
          if (!parsed.success) {
            const column = parsed.error.issues[0]?.path[0];
            const field = typeof column === "number" ? orderHeaders[column] : undefined;
            addError(`CSV record ${index + 2}: ${field ? `invalid ${field}` : "expected six fields"}.`);
            return;
          }
          const [number, status, channel, orderedOn, cents, paid] = parsed.data;
          if (numbers.has(number)) {
            addError(`CSV record ${index + 2}: duplicate order number ${number}.`);
            return;
          }
          numbers.add(number);
          rows.push({ number, status, channel, orderedOn, grossCents: Number(cents), paid: paid === "true" });
        });
      }
    } catch {
      addError("The CSV could not be parsed. Check its quoting and line breaks.");
    }
  }

  const titles = input.documents.map(({ title }) => title);
  if (new Set(titles.map((title) => title.toLowerCase())).size !== titles.length) addError("Use a different title for each policy.");
  if (!input.csv.trim() && !titles.length) addError("Add an orders CSV or at least one policy.");
  const preview: SourcePreview = { orders: rows.length, documents: titles.length, rows: rows.slice(0, 8), titles, errors };
  return { rows, preview };
}

export function previewSource(input: SourceInput) {
  return inspect(input).preview;
}

export function listSources(owner: string) {
  return query<DataSource>(`
    SELECT s.id,s.name,s.number,s.created_at AS "createdAt",
      (SELECT count(*)::int FROM source_orders o WHERE o.source_id=s.id) AS orders,
      (SELECT count(DISTINCT p.title)::int FROM source_policy_chunks p WHERE p.source_id=s.id) AS documents
    FROM data_sources s WHERE s.owner=$1 ORDER BY s.created_at DESC,s.number DESC
  `, [owner]);
}

export async function sourceDetails(owner: string, id: string): Promise<SourcePreview> {
  const [source] = (await listSources(owner)).filter((entry) => entry.id === id);
  if (!source) throw new RequestError(404, "Data source not found.");
  const [rows, titles] = await Promise.all([
    query<SourceOrder>(`SELECT number,status,channel,ordered_on::text AS "orderedOn",gross_cents AS "grossCents",paid
      FROM source_orders WHERE source_id=$1 ORDER BY number LIMIT 8`, [id]),
    query<{ title: string }>("SELECT DISTINCT title FROM source_policy_chunks WHERE source_id=$1 ORDER BY title", [id]),
  ]);
  return { orders: source.orders, documents: source.documents, rows, titles: titles.map(({ title }) => title), errors: [] };
}

function policyChunks(documents: SourceInput["documents"]) {
  return documents.flatMap(({ title, text }, index) => {
    // Keep adjacent context when a long paragraph spans a chunk boundary.
    const blocks: { id: string; title: string; body: string }[] = [];
    for (let start = 0; start < text.length; start += 1200) {
      const body = text.slice(start, start + 1400).trim();
      if (body) blocks.push({ id: `policy-${index + 1}-${start / 1200 + 1}`, title, body });
    }
    return blocks;
  });
}

export async function importSource(owner: string, input: SourceInput) {
  const { rows, preview } = inspect(input);
  if (preview.errors.length) throw new RequestError(400, preview.errors[0]);
  const chunks = policyChunks(input.documents);
  return transaction(async (client) => {
    await client.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [owner]);
    const { rows: [count] } = await client.query<{ total: number; next: number }>(`
      SELECT count(*)::int AS total,COALESCE(max(number) FILTER (WHERE name=$2),0)+1 AS next
      FROM data_sources WHERE owner=$1
    `, [owner, input.name]);
    if (count.total >= 25) throw new RequestError(409, "This workspace has reached its limit of 25 source versions.");
    const id = randomUUID();
    await client.query("INSERT INTO data_sources(id,owner,name,number) VALUES($1,$2,$3,$4)", [id, owner, input.name, count.next]);
    await client.query(`
      INSERT INTO source_orders(source_id,number,status,channel,ordered_on,gross_cents,paid)
      SELECT $1,number,status,channel,"orderedOn","grossCents",paid
      FROM jsonb_to_recordset($2::jsonb) AS r(number text,status text,channel text,"orderedOn" date,"grossCents" int,paid boolean)
    `, [id, JSON.stringify(rows)]);
    await client.query(`
      INSERT INTO source_policy_chunks(source_id,id,title,body)
      SELECT $1,id,title,body FROM jsonb_to_recordset($2::jsonb) AS p(id text,title text,body text)
    `, [id, JSON.stringify(chunks)]);
    return { id, number: count.next };
  });
}
