/** An action the AI agent proposes for one step (validated in code before it runs; see policy.ts). */
export interface AgentAction { type: string; index?: number; value?: string; path?: string; verdict?: "pass" | "fail" | "unclear"; reason: string }
/**
 * Remembered agent decisions. The same goal on an identical page (same text and elements) after the same steps, with no
 * tester hints in play, gets the decision made last time without a model call. A reused decision that is then rejected
 * or fails is forgotten. The store (the worker's database table, or memory in tests) decides how long entries live.
 */
export interface CachedDecision { action: AgentAction; desc?: string; model?: string }
export interface DecisionCache { get(key: string): Promise<CachedDecision | undefined>; put(key: string, d: CachedDecision): Promise<void>; drop(key: string): Promise<void> }
