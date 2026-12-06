// Test-process preload. Production uses the OpenAI endpoint directly.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://api.openai.com") return originalFetch(input, init);
  const key = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("authorization");
  const revoked = key === "Bearer sk-workbench-test-revoked";
  if (key !== "Bearer sk-workbench-test-project" && !(revoked && url.pathname === "/v1/models")) {
    return Response.json({ error: { message: "Invalid test credential", type: "invalid_request_error" } }, { status: 401 });
  }
  if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "gpt-4.1-mini" }] });
  if (url.pathname !== "/v1/chat/completions") throw new Error(`Unhandled test model path: ${url.pathname}`);
  const body = JSON.parse(String(init?.body ?? (input instanceof Request ? await input.text() : "")));
  const message = JSON.parse(body.messages.at(-1).content);
  const name = body.response_format?.json_schema?.name;
  const answer = name === "answer_from_store_evidence"
    ? { answer: message.citations[0].text, supported: true, citationIds: [message.citations[0].id] }
    : message.request.includes("sales")
      ? { intent: "report", start: "2026-11-01", end: "2026-11-30", topics: [] }
      : message.request.includes("tag")
        ? { intent: "tag", start: null, end: null, topics: [] }
        : { intent: "support", start: null, end: null, topics: [] };
  return Response.json({
    id: "test-completion", object: "chat.completion", created: 1, model: "gpt-4.1-mini",
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(answer) }, finish_reason: "stop" }],
    usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
  });
};
