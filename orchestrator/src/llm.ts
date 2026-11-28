/** Provider selection for the optional LLM planner/summarizer. Keys come from env only.
 *
 *   QA_LLM_BASE_URL + QA_LLM_API_KEY + QA_LLM_MODEL  -> any OpenAI-compatible chat-completions API with tool calling
 *   ANTHROPIC_API_KEY (+ optional QA_MODEL)           -> Anthropic
 *   QA_LLM_PROVIDER=openai-compatible|anthropic       -> force one
 *   (none)                                            -> deterministic planner/summary, no LLM
 */
export type LlmProvider = "openai-compatible" | "anthropic" | "none";

export function llmProvider(env: NodeJS.ProcessEnv = process.env): LlmProvider {
  const forced = env.QA_LLM_PROVIDER;
  const oai = !!(env.QA_LLM_BASE_URL && env.QA_LLM_MODEL); // key optional (e.g. local Ollama)
  const ant = !!env.ANTHROPIC_API_KEY;
  if (forced === "openai-compatible") return oai ? "openai-compatible" : "none";
  if (forced === "anthropic") return ant ? "anthropic" : "none";
  if (oai) return "openai-compatible";
  if (ant) return "anthropic";
  return "none";
}
export const llmConfigured = (env: NodeJS.ProcessEnv = process.env) => llmProvider(env) !== "none";
export const llmNote = (env: NodeJS.ProcessEnv = process.env) =>
  llmProvider(env) === "none" ? "LLM not used: no provider configured (set QA_LLM_BASE_URL/QA_LLM_MODEL/QA_LLM_API_KEY or ANTHROPIC_API_KEY)." : `LLM provider: ${llmProvider(env)}`;

/** Wall-clock limit for one LLM call (QA_LLM_TIMEOUT_S, default 100s) plus startup margin. */
export const llmTimeoutMs = (env: NodeJS.ProcessEnv = process.env) => (Math.max(10, Number(env.QA_LLM_TIMEOUT_S) || 100) + 20) * 1000;
