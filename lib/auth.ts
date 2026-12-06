import { betterAuth } from "better-auth";
import { database, query } from "./db";

let configuredAuth: ReturnType<typeof createAuth> | undefined;

export function oauthConfigured() {
  return Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET && process.env.BETTER_AUTH_SECRET);
}

export function appOrigin() {
  return process.env.BETTER_AUTH_URL ?? process.env.RENDER_EXTERNAL_URL;
}

function createAuth() {
  return betterAuth({
    database: database(),
    baseURL: appOrigin(),
    secret: process.env.BETTER_AUTH_SECRET,
    socialProviders: {
      github: {
        clientId: process.env.GITHUB_CLIENT_ID!,
        clientSecret: process.env.GITHUB_CLIENT_SECRET!,
        disableImplicitSignUp: false,
      },
    },
    account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
  });
}

export function auth() {
  if (!oauthConfigured()) return null;
  return configuredAuth ??= createAuth();
}

function isLocalRequest(headers: Headers) {
  if (process.env.WORKBENCH_LOCAL_MODE !== "true" || process.env.RENDER === "true") return false;
  const host = headers.get("host");
  return Boolean(host?.match(/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/));
}

export async function workspaceOwner(headers: Headers) {
  if (isLocalRequest(headers)) return "admin:local";
  const instance = auth();
  if (!instance) return null;
  const session = await instance.api.getSession({ headers });
  if (!session) return null;
  const [account] = await query<{ accountId: string }>(
    'SELECT "accountId" FROM "account" WHERE "userId"=$1 AND "providerId"=\'github\'', [session.user.id],
  );
  return account?.accountId ? `admin:${account.accountId}` : null;
}

export function deploymentOwner(owner: string) {
  const operator = process.env.WORKBENCH_ADMIN_GITHUB_ID;
  return owner === "admin:local" || Boolean(operator && owner === `admin:${operator}`);
}

export async function ensureWorkspace(owner: string) {
  await query("INSERT INTO workspaces(id) VALUES($1) ON CONFLICT DO NOTHING", [owner]);
}
