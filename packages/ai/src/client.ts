import { llmProvider, llmTimeoutMs } from "./llm.ts";
import { redactText } from "@qa/core/redaction.ts";

/**
 * Provider-neutral model client: any OpenAI-compatible Chat Completions API (Ollama, Gemini, OpenCode, OpenRouter...),
 * JSON-schema output, streaming, images, interruption and timing. Used by the run agent, the chat and the Jira analysis.
 */
/** One model call: what it was for, how long it took, how many images went with it. */
export interface AiCall { kind: string; ms: number; images: number; ok: boolean; at: string; interrupted?: boolean }
/** Live status of a model call ("AI is thinking about step 3"), for the panel. */
export type AiEvent = { state: "start"; label: string; at: string } | { state: "end"; label: string; at: string; ms: number; ok: boolean };
export interface ImageIn { data: string; type: string }
export interface ChatOpts { signal?: AbortSignal; log?: AiCall[]; kind?: string; onAi?: (e: AiEvent) => void }

// ---------------- model call (OpenAI-compatible: Ollama, OpenCode, ...) ----------------
export class AgentUnavailable extends Error {}
export function agentModel(): string | undefined {
  if (process.env.QA_WEB_AGENT === "0" || llmProvider() !== "openai-compatible") return undefined;
  return process.env.QA_LLM_MODEL;
}
/** The in-flight call was stopped on purpose (a tester hint came in, or the user cancelled). */
export class Interrupted extends Error {}
const llmHeaders = () => ({ "content-type": "application/json", ...(process.env.QA_LLM_API_KEY ? { authorization: `Bearer ${process.env.QA_LLM_API_KEY}` } : {}) });
const llmBase = () => process.env.QA_LLM_BASE_URL!.replace(/\/$/, "");
const reasoning = () => (process.env.QA_LLM_REASONING_EFFORT ? { reasoning_effort: process.env.QA_LLM_REASONING_EFFORT } : {});
/** User content with zero or more images (OpenAI format). */
export const userContent = (text: string, images: ImageIn[]) => (images.length ? [{ type: "text", text }, ...images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.type};base64,${i.data}` } }))] : text);
/** Waits on the model's call timeout and, if given, the caller's signal (which raises Interrupted). */
function callSignal(signal?: AbortSignal) { const t = AbortSignal.timeout(llmTimeoutMs()); return signal ? AbortSignal.any([t, signal]) : t; }

export async function chatJson<T>(system: string, user: string, schema: object, image?: string | ImageIn[], imageType = "image/jpeg", opts: ChatOpts = {}): Promise<T> {
  const images: ImageIn[] = typeof image === "string" ? [{ data: image, type: imageType }] : image ?? [];
  const body = {
    model: process.env.QA_LLM_MODEL, temperature: 0, max_tokens: 500, ...reasoning(),
    response_format: { type: "json_schema", json_schema: { name: "reply", schema } },
    // The AI exit of central redaction: every registered run secret and known secret pattern is removed from the text.
    messages: [{ role: "system", content: redactText(system) }, { role: "user", content: userContent(redactText(user), images) }],
  };
  const label = opts.kind ?? "model call", t0 = Date.now();
  opts.onAi?.({ state: "start", label, at: new Date().toISOString() });
  let ok = false;
  try {
    let r: Response;
    try { r = await fetch(`${llmBase()}/chat/completions`, { method: "POST", headers: llmHeaders(), body: JSON.stringify(body), signal: callSignal(opts.signal) }); }
    catch (e) { if (opts.signal?.aborted) throw new Interrupted("interrupted"); throw new AgentUnavailable(`model not reachable: ${(e as Error).message}`); }
    if (!r.ok) throw new AgentUnavailable(`model returned HTTP ${r.status}`);
    let j: { choices?: { message?: { content?: string } }[] };
    try { j = (await r.json()) as typeof j; } catch (e) { if (opts.signal?.aborted) throw new Interrupted("interrupted"); throw e; }
    const txt = (j.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const out = JSON.parse(txt) as T; ok = true;
    return out;
  } finally {
    const ms = Date.now() - t0;
    opts.log?.push({ kind: label, ms, images: images.length, ok, at: new Date(t0).toISOString(), ...(opts.signal?.aborted ? { interrupted: true } : {}) });
    opts.onAi?.({ state: "end", label, at: new Date().toISOString(), ms, ok });
  }
}

/**
 * Streams a plain-text answer (chat replies). onDelta gets each piece as it arrives; returns the full text.
 * Raises Interrupted when the caller's signal stops it.
 */
export async function chatStream(system: string, history: { role: "user" | "assistant"; content: string }[], user: string, images: ImageIn[], onDelta: (piece: string) => void, opts: ChatOpts & { maxTokens?: number } = {}): Promise<string> {
  const body = { model: process.env.QA_LLM_MODEL, temperature: 0.2, max_tokens: opts.maxTokens ?? 700, stream: true, ...reasoning(),
    messages: [{ role: "system", content: redactText(system) }, ...history.map((h) => ({ ...h, content: redactText(h.content) })), { role: "user", content: userContent(redactText(user), images) }] };
  const label = opts.kind ?? "chat reply", t0 = Date.now(); let ok = false, full = "";
  opts.onAi?.({ state: "start", label, at: new Date().toISOString() });
  try {
    let r: Response;
    try { r = await fetch(`${llmBase()}/chat/completions`, { method: "POST", headers: llmHeaders(), body: JSON.stringify(body), signal: callSignal(opts.signal) }); }
    catch (e) { if (opts.signal?.aborted) throw new Interrupted("interrupted"); throw new AgentUnavailable(`model not reachable: ${(e as Error).message}`); }
    if (!r.ok || !r.body) throw new AgentUnavailable(`model returned HTTP ${r.status}`);
    const dec = new TextDecoder(); let buf = "";
    try {
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          try { const piece = (JSON.parse(data) as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content ?? ""; if (piece) { full += piece; onDelta(piece); } } catch { /* keep-alive or partial line */ }
        }
      }
    } catch (e) { if (opts.signal?.aborted) throw new Interrupted("interrupted"); throw e; }
    ok = true;
    return full;
  } finally {
    const ms = Date.now() - t0;
    opts.log?.push({ kind: label, ms, images: images.length, ok, at: new Date(t0).toISOString(), ...(opts.signal?.aborted ? { interrupted: true } : {}) });
    opts.onAi?.({ state: "end", label, at: new Date().toISOString(), ms, ok });
  }
}

/**
 * Loads the model into memory ahead of the first real call (the first call otherwise pays ~20-30 s of loading).
 * Fire and forget at the start of a run, while the browser starts. Returns how long it took, or undefined.
 */
export async function warmUp(): Promise<number | undefined> {
  if (!agentModel()) return undefined;
  const t0 = Date.now();
  try {
    const r = await fetch(`${llmBase()}/chat/completions`, { method: "POST", headers: llmHeaders(), signal: callSignal(),
      body: JSON.stringify({ model: process.env.QA_LLM_MODEL, max_tokens: 1, ...reasoning(), messages: [{ role: "user", content: "ok" }] }) });
    await r.arrayBuffer(); return r.ok ? Date.now() - t0 : undefined;
  } catch { return undefined; }
}
