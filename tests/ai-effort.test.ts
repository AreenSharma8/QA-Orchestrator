import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

/**
 * Thinking set per call from how hard the task is (QA_LLM_REASONING_EFFORT=auto): simple → low, normal → high,
 * hard → max (DeepSeek V4.1 Flash's levels), with room for the reasoning on top of the answer. A fixed setting is sent
 * unchanged. OpenCode requests carry the app's own user agent and a session id; OPENCODE_API_KEY is used for its key.
 */
const seen: { effort?: string; maxTokens: number; headers: http.IncomingHttpHeaders }[] = [];
let server: http.Server, url = "";
const keys = ["QA_LLM_BASE_URL", "QA_LLM_MODEL", "QA_LLM_API_KEY", "QA_LLM_REASONING_EFFORT", "QA_LLM_EFFORT_LEVELS", "QA_LLM_FAST_MODEL", "OPENCODE_API_KEY"];
const saved: Record<string, string | undefined> = {};
let ai: typeof import("@qa/ai/client.ts");
before(async () => {
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  server = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const body = JSON.parse(b);
    seen.push({ effort: body.reasoning_effort, maxTokens: body.max_tokens, headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: "ok" }) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  Object.assign(process.env, { QA_LLM_BASE_URL: url, QA_LLM_MODEL: "deepseek-v4.1-flash", QA_LLM_REASONING_EFFORT: "auto" });
  ai = await import("@qa/ai/client.ts");
});
after(() => { server?.close(); for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
const schema = { type: "object", properties: { answer: { type: "string" } } };
const ask = (kind: string, text: string, images = 0) => ai.chatJson(kind, text, schema, Array.from({ length: images }, () => ({ data: "AAAA", type: "image/png" })), "image/png", { kind });

test("complexity: labeling and short text are simple, agent steps and one screenshot normal, verdicts and long prompts hard", () => {
  assert.equal(ai.complexityOf("classify elements", 0, 3000), "simple");
  assert.equal(ai.complexityOf("run summary", 0, 900), "simple");
  assert.equal(ai.complexityOf("task: open the cart", 0, 400), "normal", "an agent step is never simple");
  assert.equal(ai.complexityOf("model call", 1, 900), "normal");
  assert.equal(ai.complexityOf("check verdict", 0, 300), "hard");
  assert.equal(ai.complexityOf("root cause", 1, 800), "hard");
  assert.equal(ai.complexityOf("model call", 2, 500), "hard");
  assert.equal(ai.complexityOf("model call", 0, 20_000), "hard");
  assert.equal(ai.complexityOf("check verdict", 0, 300, "simple"), "simple", "the caller's word wins");
});

test("auto: each call gets the effort for its complexity, with room for the reasoning; a fixed setting is sent unchanged", async () => {
  seen.length = 0;
  await ask("classify elements", "Is 'Add to cart' a purchase control?");
  await ask("task: open the cart", "Which link opens the cart?");
  await ask("check verdict", "Did the check pass?");
  assert.deepEqual(seen.map((s) => s.effort), ["low", "high", "max"]);
  assert.deepEqual(seen.map((s) => s.maxTokens), [500 + 2000, 500 + 8000, 500 + 16_000]);
  process.env.QA_LLM_EFFORT_LEVELS = "low,low,high";
  await ask("check verdict", "Did the check pass?");
  assert.equal(seen.at(-1)!.effort, "high", "QA_LLM_EFFORT_LEVELS changes the levels");
  delete process.env.QA_LLM_EFFORT_LEVELS;
  process.env.QA_LLM_REASONING_EFFORT = "low";
  await ask("check verdict", "Did the check pass?");
  assert.equal(seen.at(-1)!.effort, "low", "a fixed effort is sent as it is");
  process.env.QA_LLM_REASONING_EFFORT = "auto";
  const log: import("@qa/ai/client.ts").AiCall[] = [];
  await ai.chatJson("s", "Did the check pass?", schema, undefined, undefined, { kind: "check verdict", log });
  assert.deepEqual([log[0].complexity, log[0].effort], ["hard", "max"], "the log records the complexity and effort");
});

test("OpenCode: the app's own user agent, a session id, and OPENCODE_API_KEY as the key", () => {
  const h = ai.requestHeaders("https://opencode.ai/inference/go/openai/v1", "k-1", "run-42");
  assert.equal(h["user-agent"], "qa-orchestrator/0.1");
  assert.equal(h["x-opencode-session"], "run-42");
  assert.equal(h.authorization, "Bearer k-1");
  assert.match(ai.requestHeaders("https://opencode.ai/inference/go/openai/v1")["x-opencode-session"], /^qa-[0-9a-f-]{36}$/, "one id per process when none is given");
  assert.equal(ai.requestHeaders("https://generativelanguage.googleapis.com/v1beta/openai")["x-opencode-session"], undefined, "only OpenCode gets the session header");
  assert.equal(ai.requestHeaders("https://notopencode.ai.evil.test/v1")["x-opencode-session"], undefined);
  assert.equal(seen[0].headers["user-agent"], "qa-orchestrator/0.1", "sent on real requests too");
});
