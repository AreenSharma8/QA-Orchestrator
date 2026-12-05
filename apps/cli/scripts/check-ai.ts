// Checks the AI settings in .env: which model each tier uses, which models the fast tier's key can use, and one small
// timed test call per tier. Never prints a key.   usage: npm run ai:check
import fs from "node:fs";
import { aiLimits, aiTiers, chatJson, closeQuota, fastTierPause, quotaUsage, type AiCall } from "@qa/ai/client.ts";

try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("could not read .env:", (e as Error).message); }
const host = (u?: string) => { try { return u ? new URL(u).host : "(not set)"; } catch { return "(invalid URL)"; } };
const t = aiTiers();
console.log(`vision tier: ${t.vision ?? "(off: QA_LLM_BASE_URL / QA_LLM_MODEL not set)"} at ${host(process.env.QA_LLM_VISION_BASE_URL ?? process.env.QA_LLM_BASE_URL)}`);
console.log(`fast tier:   ${t.fast ?? "(off: QA_LLM_FAST_MODEL not set, text calls use the vision model)"}${t.fast ? ` at ${host(process.env.QA_LLM_FAST_BASE_URL ?? process.env.QA_LLM_BASE_URL)}` : ""}`);
console.log(`fast key:    ${process.env.QA_LLM_FAST_API_KEY ? `set (${process.env.QA_LLM_FAST_API_KEY.length} characters)` : "not set"}`);

if (t.fast && process.env.QA_LLM_FAST_BASE_URL) {
  const base = process.env.QA_LLM_FAST_BASE_URL.replace(/\/$/, "");
  try {
    const r = await fetch(`${base}/models`, { headers: process.env.QA_LLM_FAST_API_KEY ? { authorization: `Bearer ${process.env.QA_LLM_FAST_API_KEY}` } : {}, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) console.log(`models list: HTTP ${r.status} ${r.status === 401 || r.status === 403 ? "(the key was refused: check QA_LLM_FAST_API_KEY)" : ""}`);
    else {
      const ids = ((await r.json()) as { data?: { id: string }[] }).data?.map((m) => m.id.replace(/^models\//, "")) ?? [];
      const flash = ids.filter((i) => /flash/i.test(i) && !/image|tts|audio|live|embed/i.test(i));
      console.log(`models your key can use: ${ids.length}; flash text models: ${flash.slice(0, 12).join(", ") || "(none listed)"}`);
      console.log(`QA_LLM_FAST_MODEL "${t.fast}" ${ids.includes(t.fast) ? "is in the list" : "is NOT in the list: pick one of the flash models above"}`);
    }
  } catch (e) { console.log(`models list: ${(e as Error).message}`); }
}

const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
for (const tier of ["fast", "vision"] as const) {
  if (tier === "fast" && !t.fast) continue;
  if (!t.vision) { console.log("no model configured"); break; }
  const log: AiCall[] = [];
  try {
    const out = await chatJson<{ ok: boolean }>("Answer in JSON.", 'Reply with {"ok": true}.', schema, undefined, undefined, { tier, log, kind: `${tier} check` });
    const c = log.at(-1)!;
    console.log(`${tier} test call: ${out.ok === true ? "OK" : "unexpected answer"} in ${c.ms} ms (answered by ${c.model}${c.fallback ? ", after the fast model failed" : ""})`);
    const pause = fastTierPause();
    if (tier === "fast" && pause) console.log(`  the fast model refused: ${pause.reason}
  text calls use the vision model until this is fixed (paused until ${pause.until})`);
  } catch (e) {
    console.log(`${tier} test call FAILED: ${(e as Error).message}${log.length ? ` (${log.map((x) => `${x.model}: ${x.ms} ms`).join(", ")})` : ""}`);
  }
}

// Free-tier limits and how much of them is used (shared with the running API and worker when Redis is set).
for (const t of aiLimits()) {
  const l = t.limits, u = await quotaUsage(t.key);
  const set = l.rpm || l.tpm || l.rpd;
  console.log(`${t.tier} limits:  ${set ? `${l.rpm || "no limit"} requests/min, ${l.tpm || "no limit"} input tokens/min, ${l.rpd || "no limit"} requests/day` : "none (QA_LLM_RPM / _TPM / _RPD not set)"}`);
  if (set) console.log(`${t.tier} used:    ${u.minuteCalls} request(s) and ~${u.minuteTokens} tokens in the last minute, ${u.today}${l.rpd ? ` of ${l.rpd}` : ""} today (Pacific day)`);
}
await closeQuota();

