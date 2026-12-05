import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient();

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api/${path}`, body === undefined
    ? { cache: "no-store" }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
  );
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw new Error(data?.error ?? "The request could not be completed.");
  return data as T;
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong.";
}
