import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "playwright";

/**
 * Accessibility checks with axe-core (WICE section 9): the WCAG rules a page breaks, with their impact and the elements
 * involved. Runs inside the page, read-only, with no AI. Its results are objective findings (they can be confirmed).
 */
export type Impact = "critical" | "serious" | "moderate" | "minor";
export interface A11yViolation { rule: string; impact: Impact; help: string; helpUrl: string; wcag: string[]; nodes: { target: string; html: string }[] }
export interface A11yResult { violations: A11yViolation[]; passes: number; incomplete: number; ms: number; error?: string }

/**
 * Runs axe-core on the page as it is now (WCAG 2.x A and AA rules) through Deque's own Playwright integration
 * (@axe-core/playwright), which injects axe into every frame, iframes included, without a <script> tag (so a strict
 * Content-Security-Policy does not block it). Never throws: a failure is reported in `error`.
 */
export async function runAxe(page: Page, o: { rules?: string[] } = {}): Promise<A11yResult> {
  const t0 = Date.now();
  try {
    // runOnly goes inside options(): a separate withTags() would be replaced by options(), running every rule
    // (best-practice ones such as heading-order included), which are not WCAG failures.
    // Legacy mode: the default mode opens a helper blank page to merge frame results, and the run closes unexpected new
    // pages (pop-ups), which broke the check on some pages ("Target page, context or browser has been closed").
    const b = new AxeBuilder({ page }).setLegacyMode(true).options(o.rules?.length
      ? { runOnly: { type: "rule", values: o.rules } }
      // WCAG 2.2 AA rules (e.g. target-size) are an option (QA_AXE_WCAG22=1): they add findings older runs did not have.
      : { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", ...(process.env.QA_AXE_WCAG22 === "1" ? ["wcag22aa"] : [])] }, resultTypes: ["violations"] });
    const res = await b.analyze();
    return {
      violations: res.violations.map((v) => ({ rule: v.id, impact: (v.impact ?? "minor") as Impact, help: v.help, helpUrl: v.helpUrl, wcag: v.tags.filter((t) => /^wcag\d/.test(t)),
        nodes: v.nodes.slice(0, 10).map((n) => ({ target: n.target.map(String).join(" "), html: n.html.slice(0, 200) })) })),
      passes: res.passes.length, incomplete: res.incomplete.length, ms: Date.now() - t0,
    };
  } catch (e) { return { violations: [], passes: 0, incomplete: 0, ms: Date.now() - t0, error: (e as Error).message.split("\n")[0].slice(0, 200) }; }
}

/** Sorts impacts: critical first. */
export const impactRank: Record<Impact, number> = { critical: 4, serious: 3, moderate: 2, minor: 1 };
