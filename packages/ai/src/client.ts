import { llmProvider, llmTimeoutMs } from "./llm.ts";
import { redactText } from "@qa/core/redaction.ts";
import { estimateTokens, reserve, type QuotaLimits } from "./quota.ts";
export { closeQuota, usage as quotaUsage } from "./quota.ts";

/**
 * Provider-neutral model client: any OpenAI-compatible Chat Completions API (Ollama, Gemini, OpenCode, OpenRouter...),
 * JSON-schema output, streaming, images, interruption and timing. Used by the run agent, the chat and the Jira analysis.
 *
 * Two tiers, both set in .env:
 *   vision  QA_LLM_VISION_BASE_URL / _MODEL / _API_KEY / _REASONING_EFFORT, else the QA_LLM_* settings: calls with images
 *   fast    QA_LLM_FAST_BASE_URL / _MODEL / _API_KEY / _REASONING_EFFORT (base URL and key default to the vision tier's):
 *           text-only calls (most agent steps, planning, summaries, chat without screenshots)
 * Without a fast model every call uses the vision tier, as before. A fast-tier call that fails or returns unusable
 * output is asked again once on the vision tier, so a weaker fast model cannot stall a run.
 */
export type Tier = "fast" | "vision";
/** One model call: what it was for, how long it took, how many images went with it, which model answered. */
export interface AiCall { kind: string; ms: number; images: number; ok: boolean; at: string; interrupted?: boolean; model?: string; tier?: Tier; cached?: boolean; fallback?: boolean;
  /** Tokens sent and received (the provider's count when it gives one, else an estimate of what was sent), for cost. */ tokensIn?: number; tokensOut?: number }
/** Live status of a model call ("AI is thinking about step 3"), for the panel. */
export type AiEvent = { state: "start"; label: string; at: string } | { state: "end"; label: string; at: string; ms: number; ok: boolean };
export interface ImageIn { data: string; type: string }
export interface ChatOpts { signal?: AbortSignal; log?: AiCall[]; kind?: string; onAi?: (e: AiEvent) => void; /** Force a tier; default: images → vision, text → fast. */ tier?: Tier; /** Answer size for structured calls (default 500 tokens). */ maxTokens?: number }

// ---------------- configuration ----------------
interface TierCfg { tier: Tier; base: string; model: string; key?: string; effort?: string; limits: QuotaLimits }
/** Free-tier limits of a tier (see quota.ts): QA_LLM[_VISION|_FAST]_RPM / _TPM / _RPD; unset = no limit. */
const limitsOf = (...prefixes: string[]): QuotaLimits => {
  const n = (k: string) => Number(prefixes.map((p) => env(`${p}_${k}`)).find((v) => v !== undefined) ?? 0) || 0;
  return { rpm: n("RPM"), tpm: n("TPM"), rpd: n("RPD") };
};
/** The counter a tier's calls share: one per provider address and model (the provider counts per project and model). */
export const quotaKey = (c: { base: string; model: string }) => `${c.base.replace(/^https?:\/\//, "").split("/")[0]}|${c.model}`;
const env = (k: string) => process.env[k]?.trim() || undefined;
function visionCfg(): TierCfg | undefined {
  const base = env("QA_LLM_VISION_BASE_URL") ?? env("QA_LLM_BASE_URL"), model = env("QA_LLM_VISION_MODEL") ?? env("QA_LLM_MODEL");
  if (!base || !model) return undefined;
  return { tier: "vision", base: base.replace(/\/$/, ""), model, key: env("QA_LLM_VISION_API_KEY") ?? env("QA_LLM_API_KEY"), effort: env("QA_LLM_VISION_REASONING_EFFORT") ?? env("QA_LLM_REASONING_EFFORT"), limits: limitsOf("QA_LLM_VISION", "QA_LLM") };
}
function fastCfg(): TierCfg | undefined {
  const v = visionCfg(), model = env("QA_LLM_FAST_MODEL");
  if (!model) return undefined;
  const base = env("QA_LLM_FAST_BASE_URL") ?? v?.base;
  if (!base) return undefined;
  return { tier: "fast", base: base.replace(/\/$/, ""), model, key: env("QA_LLM_FAST_API_KEY") ?? (env("QA_LLM_FAST_BASE_URL") ? undefined : v?.key), effort: env("QA_LLM_FAST_REASONING_EFFORT"), limits: limitsOf("QA_LLM_FAST") };
}
/** The models in use, for reports and the UI. */
export function aiTiers(): { vision?: string; fast?: string } { return { vision: visionCfg()?.model, fast: fastCfg()?.model }; }
/** Each tier's model, counter key and free-tier limits, for `npm run ai:check`. */
export function aiLimits() { return [visionCfg(), fastCfg()].filter((c): c is TierCfg => !!c).map((c) => ({ tier: c.tier, model: c.model, key: quotaKey(c), limits: c.limits })); }
function pick(images: number, forced?: Tier): TierCfg {
  const v = visionCfg()!, f = fastCfg();
  if (forced === "vision" || images > 0 || !f) return v;
  if (!forced && Date.now() < fastPausedUntil) return v; // the fast provider refused for a lasting reason: skip it for a while
  return f;
}
/**
 * A fast provider that refuses for a reason that will not pass in seconds (no balance, bad key, a used-up free or daily
 * allowance) is skipped for QA_LLM_FAST_PAUSE_S (default 300) so a run does not pay for the refusal on every step.
 */
let fastPausedUntil = 0, fastPauseReason = "";
export const fastTierPause = () => (Date.now() < fastPausedUntil ? { until: new Date(fastPausedUntil).toISOString(), reason: fastPauseReason } : undefined);
export function resetFastTierPause() { fastPausedUntil = 0; fastPauseReason = ""; }
export class AgentUnavailable extends Error {}
/** The provider refused with an HTTP status; lasting refusals carry lasting=true. */
export class ProviderRefused extends AgentUnavailable {
  constructor(public status: number, public lasting: boolean, detail: string, public retryAfterMs?: number) { super(`model returned HTTP ${status}${detail ? `: ${detail}` : ""}`); }
}

// ---------------- model call (OpenAI-compatible: Ollama, OpenCode, Gemini ...) ----------------
/** The vision (main) model when AI is on; undefined when it is off. */
export function agentModel(): string | undefined {
  if (process.env.QA_WEB_AGENT === "0" || llmProvider() !== "openai-compatible") return undefined;
  return visionCfg()?.model;
}
/** The in-flight call was stopped on purpose (a tester hint came in, or the user cancelled). */
export class Interrupted extends Error {}
const headers = (c: TierCfg) => ({ "content-type": "application/json", ...(c.key ? { authorization: `Bearer ${c.key}` } : {}) });
const effort = (c: TierCfg) => (c.effort ? { reasoning_effort: c.effort } : {});
/** User content with zero or more images (OpenAI format). */
export const userContent = (text: string, images: ImageIn[]) => (images.length ? [{ type: "text", text }, ...images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.type};base64,${i.data}` } }))] : text);
/** Waits on the model's call timeout and, if given, the caller's signal (which raises Interrupted). */
function callSignal(signal?: AbortSignal) { const t = AbortSignal.timeout(llmTimeoutMs()); return signal ? AbortSignal.any([t, signal]) : t; }
const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u);

// ---------------- provider answers: busy and refused ----------------
/**
 * No limits of our own on how often or how many calls are sent. When the provider answers 429 (too many requests) or
 * 503 (busy) for a short while, the call waits as long as it asks (Retry-After, at most 30 s) and is sent once more.
 * A lasting refusal (no balance, refused key, a used-up allowance) is not retried; see the fast-tier pause above.
 */
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(new Interrupted("interrupted"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Interrupted("interrupted")); }, { once: true });
});
/** Retry-After in ms (seconds or an HTTP date), capped at 30 s; 5 s when the provider gives none. */
function retryAfter(r: Response): number {
  const h = r.headers.get("retry-after");
  const ms = !h ? 5000 : /^\d+(\.\d+)?$/.test(h) ? Number(h) * 1000 : Math.max(0, Date.parse(h) - Date.now());
  return Math.min(30_000, Math.max(500, Number.isFinite(ms) ? ms : 5000));
}
/** Sends one model request; a short 429/503 answer is waited out and sent once more, a lasting refusal is thrown. */
async function send(c: TierCfg, body: { messages: { content: unknown }[] }, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    // Free-tier limits: wait for room in the minute; refuse (until midnight Pacific) once the day is used up.
    const q = await reserve(quotaKey(c), c.limits, estimateTokens(body.messages), (ms) => sleep(ms, signal));
    if (!q.ok) throw new ProviderRefused(429, true, `the daily limit of ${q.limit} requests for ${c.model} is used up (free tier); it resets at ${q.resetAt.toLocaleString()} (midnight Pacific time)`, q.resetAt.getTime() - Date.now());
    let r: Response;
    try { r = await fetch(`${c.base}/chat/completions`, { method: "POST", headers: headers(c), body: JSON.stringify(body), signal: callSignal(signal) }); }
    catch (e) { if (signal?.aborted) throw new Interrupted("interrupted"); throw new AgentUnavailable(`model not reachable: ${(e as Error).message}`); }
    if (r.status === 429 || r.status === 503 || r.status === 401 || r.status === 402 || r.status === 403) {
      const detail = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
      // Lasting: no balance, refused key, or a used-up allowance (quota / free / daily limit) rather than "slow down".
      // A Retry-After of more than a minute (e.g. hours until a free allowance resets) is a lasting refusal too.
      const ra = r.headers.get("retry-after"), raS = ra && /^\d+(\.\d+)?$/.test(ra) ? Number(ra) : ra ? (Date.parse(ra) - Date.now()) / 1000 : undefined;
      const lasting = [401, 402, 403].includes(r.status) || (r.status === 429 && ((raS ?? 0) > 60 || /quota|usage limit|limit reached|free usage|exceeded|billing|balance|per day|daily/i.test(detail)));
      if (!lasting && attempt === 0) { await sleep(retryAfter(r), signal); continue; }
      throw new ProviderRefused(r.status, lasting, detail.replace(/"(?:api[_-]?key|token)"\s*:\s*"[^"]*"/gi, ""), raS && raS > 0 ? raS * 1000 : undefined);
    }
    return r;
  }
}

/** A structured (JSON schema) answer. Images go to the vision tier; text-only calls to the fast tier when one is set. */
export async function chatJson<T>(system: string, user: string, schema: object, image?: string | ImageIn[], imageType = "image/jpeg", opts: ChatOpts = {}): Promise<T> {
  const images: ImageIn[] = typeof image === "string" ? [{ data: image, type: imageType }] : image ?? [];
  const first = pick(images.length, opts.tier);
  try { return await callJson<T>(first, system, user, schema, images, opts, false); }
  catch (e) {
    if (e instanceof Interrupted || first.tier === "vision") throw e;
    if (e instanceof ProviderRefused && e.lasting) {
      // As long as the provider asks (its Retry-After, at most 6 hours), else QA_LLM_FAST_PAUSE_S (default 300 s).
      const ms = Math.min(6 * 3600_000, e.retryAfterMs ?? Number(env("QA_LLM_FAST_PAUSE_S") ?? 300) * 1000);
      fastPausedUntil = Date.now() + ms; fastPauseReason = e.message;
      console.warn(`[ai] fast model paused for ${Math.round(ms / 60_000)} min: ${e.message}`);
    }
    // The fast model failed (unreachable, refused, unusable JSON): ask the vision model once instead.
    return callJson<T>(pick(images.length, "vision"), system, user, schema, images, opts, true);
  }
}
async function callJson<T>(c: TierCfg, system: string, user: string, schema: object, images: ImageIn[], opts: ChatOpts, fallback: boolean): Promise<T> {
  const body = {
    model: c.model, temperature: 0, max_tokens: opts.maxTokens ?? 500, ...effort(c),
    response_format: { type: "json_schema", json_schema: { name: "reply", schema } },
    // The AI exit of central redaction: every registered run secret and known secret pattern is removed from the text.
    messages: [{ role: "system", content: redactText(system) }, { role: "user", content: userContent(redactText(user), images) }],
  };
  const label = opts.kind ?? "model call", t0 = Date.now();
  opts.onAi?.({ state: "start", label, at: new Date().toISOString() });
  let ok = false, usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  try {
    const r = await send(c, body, opts.signal);
    if (!r.ok) { await r.arrayBuffer().catch(() => {}); throw new AgentUnavailable(`model returned HTTP ${r.status}`); }
    let j: { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    try { j = (await r.json()) as typeof j; } catch (e) { if (opts.signal?.aborted) throw new Interrupted("interrupted"); throw e; }
    usage = j.usage;
    const txt = (j.choices?.[0]?.message?.content ?? "").replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    const out = JSON.parse(txt) as T; ok = true;
    return out;
  } finally {
    const ms = Date.now() - t0;
    opts.log?.push({ kind: label, ms, images: images.length, ok, at: new Date(t0).toISOString(), model: c.model, tier: c.tier, ...(fallback ? { fallback: true } : {}), ...(opts.signal?.aborted ? { interrupted: true } : {}),
      tokensIn: usage?.prompt_tokens ?? estimateTokens(body.messages), tokensOut: usage?.completion_tokens ?? 0 });
    opts.onAi?.({ state: "end", label, at: new Date().toISOString(), ms, ok });
  }
}

/**
 * Streams a plain-text answer (chat replies). onDelta gets each piece as it arrives; returns the full text.
 * Same tier rule: a reply about an attached screenshot uses the vision model, plain chat the fast one.
 */
export async function chatStream(system: string, history: { role: "user" | "assistant"; content: string }[], user: string, images: ImageIn[], onDelta: (piece: string) => void, opts: ChatOpts & { maxTokens?: number } = {}): Promise<string> {
  const c = pick(images.length, opts.tier);
  const body = { model: c.model, temperature: 0.2, max_tokens: opts.maxTokens ?? 700, stream: true, ...effort(c),
    messages: [{ role: "system", content: redactText(system) }, ...history.map((h) => ({ ...h, content: redactText(h.content) })), { role: "user", content: userContent(redactText(user), images) }] };
  const label = opts.kind ?? "chat reply", t0 = Date.now(); let ok = false, full = "";
  opts.onAi?.({ state: "start", label, at: new Date().toISOString() });
  try {
    const r = await send(c, body, opts.signal);
    if (!r.ok || !r.body) { await r.arrayBuffer().catch(() => {}); throw new AgentUnavailable(`model returned HTTP ${r.status}`); }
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
    opts.log?.push({ kind: label, ms, images: images.length, ok, at: new Date(t0).toISOString(), model: c.model, tier: c.tier, ...(opts.signal?.aborted ? { interrupted: true } : {}) });
    opts.onAi?.({ state: "end", label, at: new Date().toISOString(), ms, ok });
  }
}

/**
 * Loads local models into memory ahead of the first real call (a local model otherwise pays ~20-30 s of loading on its
 * first call). Hosted models need no warm-up and are not called. Fire and forget at the start of a run.
 * Returns how long the slowest warm-up took, or undefined when nothing was warmed.
 */
export async function warmUp(): Promise<number | undefined> {
  if (!agentModel()) return undefined;
  const tiers = [visionCfg(), fastCfg()].filter((c): c is TierCfg => !!c && isLocal(c.base));
  const seen = new Set<string>(), todo = tiers.filter((c) => !seen.has(`${c.base}|${c.model}`) && seen.add(`${c.base}|${c.model}`));
  if (!todo.length) return undefined;
  const t0 = Date.now();
  const res = await Promise.all(todo.map(async (c) => {
    try {
      const r = await fetch(`${c.base}/chat/completions`, { method: "POST", headers: headers(c), signal: callSignal(),
        body: JSON.stringify({ model: c.model, max_tokens: 1, ...effort(c), messages: [{ role: "user", content: "ok" }] }) });
      await r.arrayBuffer(); return r.ok;
    } catch { return false; }
  }));
  return res.some(Boolean) ? Date.now() - t0 : undefined;
}
