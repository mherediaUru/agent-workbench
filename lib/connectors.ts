import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { query } from "./db";
import { tag, type Approval, type Backend, type Citation, type Order, type Report } from "./domain";
import { policies } from "./fixtures";
import { RequestError } from "./errors";

const orderNumberSchema = z.string().regex(/^\d{4,10}$/);

const policyTopic = z.enum(["shipping", "returns", "warranty"]);

export interface Store {
  lookup(number: string): Promise<Order | null>;
  tag(approval: Approval): Promise<Order>;
  report(start: string, end: string): Promise<Report>;
  search(question: string, topics: z.infer<typeof policyTopic>[]): Promise<Citation[]>;
}

export function fixtureStore(scope: string): Store {
  async function lookup(number: string): Promise<Order | null> {
    const [order] = await query<Order>(`
      SELECT o.number AS id, o.number, o.status, o.channel,
        COALESCE((SELECT array_agg(t.tag ORDER BY t.tag) FROM order_tags t
          WHERE t.scope=$1 AND t.order_number=o.number), '{}') AS tags
      FROM orders o WHERE o.number=$2
    `, [scope, number]);
    return order ?? null;
  }

  return {
    lookup,
    async search(_question, topics) { return policies.filter((policy) => topics.some((topic) => topic === policy.id)); },
    async tag(approval) {
      await query("INSERT INTO order_tags(scope,order_number,tag) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [scope, approval.orderNumber, tag]);
      const order = await lookup(approval.orderNumber);
      if (!order) throw new Error("The order could not be found after the update.");
      return order;
    },
    async report(start, end) {
      const rows = await query<Report["rows"][number]>(`
        SELECT channel, count(*)::int AS orders, sum(gross_cents)::int AS "grossCents"
        FROM orders WHERE paid AND ordered_on BETWEEN $1::date AND $2::date GROUP BY channel ORDER BY channel
      `, [start, end]);
      return { start, end, rows };
    },
  };
}

type ShopifyOrder = { id: string; name: string; displayFulfillmentStatus: string; tags: string[] };
let shopifyToken: { value: string; expires: number } | undefined;

export function shopifyConfigured() {
  return Boolean(
    process.env.SHOPIFY_DEV_SHOP?.match(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/) &&
    (process.env.SHOPIFY_DEV_ACCESS_TOKEN || (process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET)),
  );
}

function shopifyOrigin() {
  const shop = process.env.SHOPIFY_DEV_SHOP;
  if (!shopifyConfigured()) throw new Error("The Shopify development store is unavailable.");
  return `https://${shop}`;
}

async function accessToken() {
  if (process.env.SHOPIFY_DEV_ACCESS_TOKEN) return process.env.SHOPIFY_DEV_ACCESS_TOKEN;
  if (shopifyToken && shopifyToken.expires > Date.now()) return shopifyToken.value;
  const response = await fetch(`${shopifyOrigin()}/admin/oauth/access_token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env.SHOPIFY_CLIENT_ID ?? "",
      client_secret: process.env.SHOPIFY_CLIENT_SECRET ?? "",
    }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("Shopify did not accept the development store credentials.");
  const token = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() }).parse(await response.json());
  shopifyToken = { value: token.access_token, expires: Date.now() + Math.max(1, token.expires_in - 120) * 1000 };
  return shopifyToken.value;
}

async function shopifyRequest<T>(document: string, variables: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${shopifyOrigin()}/admin/api/2026-10/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await accessToken() },
    body: JSON.stringify({ query: document, variables }),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Shopify returned HTTP ${response.status}.`);
  const result = await response.json() as { data?: T; errors?: unknown[] };
  if (result.errors?.length || !result.data) throw new Error("Shopify rejected the order request.");
  return result.data;
}

function normalize(order: ShopifyOrder): Order {
  return {
    id: order.id, number: order.name.replace(/^#/, ""), tags: order.tags,
    status: order.displayFulfillmentStatus.toLowerCase().replaceAll("_", " "),
    channel: "Shopify development store",
  };
}

function shopifyStore(): Store {
  async function lookup(number: string) {
    const value = orderNumberSchema.parse(number);
    const data = await shopifyRequest<{ orders: { nodes: ShopifyOrder[] } }>(
      "query FindOrder($search:String!) {orders(first:5,query:$search){nodes{id name displayFulfillmentStatus tags}}}",
      { search: `name:#${value}` },
    );
    const matching = data.orders.nodes.filter((order) => order.name === `#${value}` || order.name === value);
    return matching.length === 1 ? normalize(matching[0]) : null;
  }

  return {
    lookup,
    async search() { return []; },
    async tag(approval) {
      const current = await lookup(approval.orderNumber);
      if (!current || current.id !== approval.orderId) throw new Error("The approved Shopify order could not be verified.");
      if (current.tags.includes(tag)) return current;
      const data = await shopifyRequest<{ tagsAdd: { node: ShopifyOrder | null; userErrors: unknown[] } }>(
        "mutation TagOrder($id:ID!,$tags:[String!]!){tagsAdd(id:$id,tags:$tags){node{... on Order{id name displayFulfillmentStatus tags}} userErrors{field message}}}",
        { id: current.id, tags: [tag] },
      );
      if (data.tagsAdd.userErrors.length || !data.tagsAdd.node?.tags.includes(tag)) {
        throw new Error("Shopify did not confirm the order tag.");
      }
      return normalize(data.tagsAdd.node);
    },
    async report() {
      throw new Error("Sales reports use the seeded dataset.");
    },
  };
}

export function workspaceStore(owner: string, sourceId: string, scope: string): Store {
  async function lookup(number: string) {
    const [order] = await query<Order>(`
      SELECT d.id || ':' || o.number AS id,o.number,o.status,o.channel,
        COALESCE((SELECT array_agg(t.tag ORDER BY t.tag) FROM source_order_tags t
          WHERE t.source_id=d.id AND t.scope=$3 AND t.number=o.number),'{}') AS tags
      FROM data_sources d JOIN source_orders o ON o.source_id=d.id
      WHERE d.id=$1 AND d.owner=$2 AND o.number=$4
    `, [sourceId, owner, scope, number]);
    return order ?? null;
  }

  return {
    lookup,
    async tag(approval) {
      if (approval.orderId !== `${sourceId}:${approval.orderNumber}` || approval.tag !== tag) {
        throw new RequestError(409, "The approval does not match this order and data version.");
      }
      await query(`
        INSERT INTO source_order_tags(source_id,scope,number,tag)
        SELECT d.id,$3,o.number,$5 FROM data_sources d JOIN source_orders o ON o.source_id=d.id
        WHERE d.id=$1 AND d.owner=$2 AND o.number=$4 ON CONFLICT DO NOTHING
      `, [sourceId, owner, scope, approval.orderNumber, tag]);
      const order = await lookup(approval.orderNumber);
      if (!order) throw new RequestError(404, "The approved order no longer exists in this data version.");
      return order;
    },
    async report(start, end) {
      const rows = await query<Report["rows"][number]>(`
        SELECT o.channel,count(*)::int AS orders,sum(o.gross_cents)::float8 AS "grossCents"
        FROM data_sources d JOIN source_orders o ON o.source_id=d.id
        WHERE d.id=$1 AND d.owner=$2 AND o.paid AND o.ordered_on BETWEEN $3::date AND $4::date
        GROUP BY o.channel ORDER BY o.channel
      `, [sourceId, owner, start, end]);
      return { start, end, rows };
    },
    search(question, topics) {
      const words = [...new Set([...(question.toLowerCase().match(/[\p{L}]{3,30}/gu) ?? []), ...topics])]
        .filter((word) => !["policy", "store", "please", "help", "tell"].includes(word)).slice(0, 30);
      if (!words.length) return Promise.resolve([]);
      return query<Citation>(`
        WITH terms AS (SELECT to_tsquery('english',string_agg(quote_literal(word),' | ')) AS q FROM unnest($3::text[]) AS word)
        SELECT p.id,p.title,p.body AS text FROM data_sources d JOIN source_policy_chunks p ON p.source_id=d.id
        CROSS JOIN terms WHERE d.id=$1 AND d.owner=$2 AND p.search @@ terms.q
        ORDER BY ts_rank(p.search,terms.q) DESC,p.id LIMIT 4
      `, [sourceId, owner, words]);
    },
  };
}

export function storeFor(backend: Backend, scope: string, owner: string, sourceId: string | null) {
  if (backend === "shopify") return shopifyStore();
  if (backend === "workspace") {
    if (!sourceId) throw new RequestError(409, "The workflow requires a data source.");
    return workspaceStore(owner, sourceId, scope);
  }
  return fixtureStore(scope);
}

export function createTools(store: Store) {
  return {
    lookup_order: tool(({ number }) => store.lookup(number), {
      name: "lookup_order", description: "Look up an exact order number.", schema: z.object({ number: orderNumberSchema }),
    }),
    sales_report: tool(({ start, end }) => store.report(start, end), {
      name: "sales_report", description: "Read paid orders and gross revenue in USD by channel over an inclusive range.",
      schema: z.object({ start: z.iso.date(), end: z.iso.date() }),
    }),
    search_policy: tool(({ question, topics }) => store.search(question, topics), {
      name: "search_policy", description: "Read the store policy library.",
      schema: z.object({ question: z.string().min(1).max(1800), topics: z.array(policyTopic) }),
    }),
  };
}
