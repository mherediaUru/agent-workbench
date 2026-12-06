import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { deploymentOwner } from "./auth";
import { query } from "./db";
import type { ModelSettings } from "./domain";
import { RequestError } from "./errors";

async function credentialKey() {
  const path = process.env.WORKBENCH_CREDENTIAL_KEY_FILE;
  const encoded = process.env.WORKBENCH_CREDENTIAL_KEY ?? (path ? (await readFile(path, "utf8")).trim() : "");
  const key = Buffer.from(encoded, "base64");
  return key.length === 32 ? key : null;
}

export async function initializeCredentialKey() {
  const path = process.env.WORKBENCH_CREDENTIAL_KEY_FILE;
  if (!path || process.env.WORKBENCH_CREDENTIAL_KEY) return;
  try {
    await writeFile(path, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

async function requireCredentialKey() {
  const key = await credentialKey().catch(() => null);
  if (!key) throw new RequestError(503, "Model connections are unavailable on this instance.");
  return key;
}

export function supportedModels() {
  const models = (process.env.WORKBENCH_MODELS ?? "gpt-5-mini,gpt-4.1-mini")
    .split(",").map((name) => name.trim()).filter(Boolean);
  return [...new Set(models)];
}

async function discoverModels(apiKey: string) {
  let response;
  try {
    response = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10000),
      cache: "no-store",
    });
  } catch {
    throw new RequestError(502, "OpenAI could not be reached. Try the connection test again.");
  }
  if (response.status === 401 || response.status === 403) {
    throw new RequestError(400, "OpenAI rejected this key or its permissions. Check the project key and model-list access.");
  }
  if (!response.ok) throw new RequestError(502, "OpenAI could not list models for this project. Try again.");
  const result = z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(await response.json().catch(() => null));
  if (!result.success) throw new RequestError(502, "OpenAI returned an unexpected model list.");
  const available = new Set(result.data.data.map(({ id }) => id));
  const models = supportedModels().filter((id) => available.has(id));
  if (!models.length) throw new RequestError(400, "This OpenAI project has no access to a supported model.");
  return models;
}

type Connection = { secret: string; models: string[] };

async function connection(owner: string) {
  const [record] = await query<Connection>("SELECT secret,models FROM model_connections WHERE owner=$1", [owner]);
  return record;
}

export async function modelSettings(owner: string): Promise<ModelSettings> {
  const [record, key] = await Promise.all([connection(owner), credentialKey().catch(() => null)]);
  const supported = supportedModels();
  return { enabled: Boolean(key), connected: Boolean(record), models: record?.models.filter((model) => supported.includes(model)) ?? [] };
}

export async function workspaceModels(owner: string) {
  const settings = await modelSettings(owner);
  const shared = deploymentOwner(owner) && process.env.OPENAI_API_KEY ? supportedModels() : [];
  return ["fixture", ...(settings.connected ? settings.enabled ? settings.models : [] : shared)];
}

export async function connectModel(owner: string, apiKey: string): Promise<ModelSettings> {
  const key = await requireCredentialKey();
  const models = await discoverModels(apiKey);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(owner));
  const encrypted = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  const secret = [nonce, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64")).join(".");
  await query(`
    INSERT INTO model_connections(owner,secret,models) VALUES($1,$2,$3)
    ON CONFLICT(owner) DO UPDATE SET secret=excluded.secret,models=excluded.models,updated_at=now()
  `, [owner, secret, models]);
  return { enabled: true, connected: true, models };
}

async function decrypt(owner: string, secret: string) {
  const key = await requireCredentialKey();
  const [nonce, tag, encrypted] = secret.split(".").map((part) => Buffer.from(part, "base64"));
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(owner));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    throw new RequestError(409, "The OpenAI connection could not be opened. Reconnect your project key.");
  }
}

export async function testModelConnection(owner: string): Promise<ModelSettings> {
  const record = await connection(owner);
  if (!record) throw new RequestError(409, "Add an OpenAI project key first.");
  const models = await discoverModels(await decrypt(owner, record.secret));
  const rows = await query<{ owner: string }>(
    "UPDATE model_connections SET models=$2,updated_at=now() WHERE owner=$1 AND secret=$3 RETURNING owner",
    [owner, models, record.secret],
  );
  if (!rows.length) throw new RequestError(409, "The connection changed. Test it again.");
  return { enabled: true, connected: true, models };
}

export async function disconnectModel(owner: string) {
  await query("DELETE FROM model_connections WHERE owner=$1", [owner]);
  return modelSettings(owner);
}

export async function resolveModelKey(owner: string, model: string) {
  if (model === "fixture") return undefined;
  if (!owner.startsWith("demo:")) {
    const record = await connection(owner);
    if (record) {
      if (!record.models.includes(model) || !supportedModels().includes(model)) {
        throw new RequestError(409, "This model is no longer available. Test the OpenAI connection or choose another model.");
      }
      return decrypt(owner, record.secret);
    }
  }
  const shared = deploymentOwner(owner) || (owner.startsWith("demo:") && model === process.env.WORKBENCH_DEMO_MODEL);
  if (shared && process.env.OPENAI_API_KEY && supportedModels().includes(model)) return process.env.OPENAI_API_KEY;
  throw new RequestError(409, "Connect an OpenAI project key to run this model.");
}

export function safeModelError(error: unknown) {
  if (error instanceof RequestError) return error;
  const status = typeof error === "object" && error !== null && "status" in error ? error.status : null;
  if (status === 401 || status === 403) return new RequestError(422, "OpenAI rejected the key or model access. Check Model settings.");
  if (status === 429) return new RequestError(422, "OpenAI returned a rate or quota limit. Check your project limits.");
  return new RequestError(502, "The model could not complete the request. Try again.");
}
