import crypto from "node:crypto";
import { maskName, normalizeRoute } from "./coverage-graph.ts";

/**
 * The workflow cache (a trajectory cache): a task the AI agent finished (log in, sign up, edit the profile, a tester's
 * request) is remembered as SEMANTIC steps, and the next run on the same site replays them without a model call. When
 * the site changed and the replay no longer works, the AI takes over (self-healing) and its new path replaces the
 * stale one.
 *
 * - Steps name controls by role and accessible name (with the link's destination and the field's placeholder as
 *   fallbacks), never by CSS paths, so a moved or restyled button still matches.
 * - Values are kept as templates ({{username}}, {{password}}, {{saved-name}}): a secret is never stored; the replay
 *   fills them from the run's own test account and saved data, as the agent does.
 * - A replay passes only when every step worked AND it ends on the page the AI ended on.
 * - Only tasks are cached: a check needs a fresh judgement every time.
 */
export type QuestType = "login" | "signup" | "logout" | "profile" | "checkout" | "task";
export interface CachedStep {
  action: "click" | "fill" | "hover" | "goto";
  locator: { role?: string; name?: string; tag?: string; type?: string; href?: string };
  /** fill: the template or plain text (never a resolved secret); goto: the site path. */
  value?: string;
  /** The route the page was on after this step. */
  route?: string;
}
export interface WorkflowEntry {
  signature: string; quest: QuestType; goal: string; startRoute: string; endRoute: string;
  steps: CachedStep[]; savedAt: string; lastVerifiedAt: string; replays: number; heals: number; model?: string;
}
export interface WorkflowCache { get(signature: string): Promise<WorkflowEntry | undefined>; put(e: WorkflowEntry): Promise<void>; drop(signature: string): Promise<void> }

export function questOf(goal: string): QuestType {
  const g = goal.toLowerCase();
  return /sign ?up|register|create (an )?account/.test(g) ? "signup" : /log ?out|sign ?out/.test(g) ? "logout" : /log ?in|sign ?in/.test(g) ? "login"
    : /checkout|place (the |an )?order|pay(ment)?\b|razorpay|stripe/.test(g) ? "checkout" : /profile|account (details|settings)/.test(g) ? "profile" : "task";
}
/** Same site, same starting route, same task (wording normalised): the same workflow. */
export function workflowSignature(host: string, startUrl: string, goal: { kind: string; text: string }): string {
  const route = normalizeRoute(startUrl).replace(/^[a-z]+:\/\/[^/]+/i, "") || "/";
  return crypto.createHash("sha256").update([host.replace(/^www\./, "").toLowerCase(), route, goal.kind, maskName(goal.text).replace(/[^a-z0-9# ]+/g, "")].join("\n")).digest("hex").slice(0, 40);
}
/** A value that may be stored: a template, or plain text in a field that is not a password. */
export function storableValue(v: string, fieldType: string): string | undefined {
  if (/^\s*\{\{[^}]+\}\}\s*$/.test(v)) return v.trim();
  if (fieldType === "password" || /\{\{/.test(v)) return undefined;
  return v;
}
export function memoryWorkflowCache(): WorkflowCache & { entries: Map<string, WorkflowEntry> } {
  const entries = new Map<string, WorkflowEntry>();
  return { entries, async get(s) { return entries.get(s); }, async put(e) { entries.set(e.signature, structuredClone(e)); }, async drop(s) { entries.delete(s); } };
}
