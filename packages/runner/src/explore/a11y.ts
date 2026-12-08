import { createRequire } from "node:module";
import type { Page } from "playwright";

/**
 * Accessibility checks with axe-core (WICE section 9): the WCAG rules a page breaks, with their impact and the elements
 * involved. Runs inside the page, read-only, with no AI. Its results are objective findings (they can be confirmed).
 */
export type Impact = "critical" | "serious" | "moderate" | "minor";
export interface A11yViolation { rule: string; impact: Impact; help: string; helpUrl: string; wcag: string[]; nodes: { target: string; html: string }[] }
export interface A11yResult { violations: A11yViolation[]; passes: number; incomplete: number; ms: number; error?: string }

const require = createRequire(import.meta.url);
let source: string | undefined;
const axeSource = () => (source ??= (require("axe-core") as { source: string }).source);

/** Runs axe-core on the page as it is now (WCAG 2.x A and AA rules). Never throws: a failure is reported in `error`. */
export async function runAxe(page: Page, o: { rules?: string[] } = {}): Promise<A11yResult> {
  const t0 = Date.now();
  try {
    // Injected through evaluate (not a <script> tag), so a strict Content-Security-Policy does not block it.
    if (!(await page.evaluate("typeof window.axe === 'object'").catch(() => false))) await page.evaluate(axeSource());
    const r = await page.evaluate(async (only) => {
      const axe = (window as unknown as { axe: { run: (ctx: unknown, opts: unknown) => Promise<{ violations: { id: string; impact: string; help: string; helpUrl: string; tags: string[]; nodes: { target: unknown[]; html: string }[] }[]; passes: unknown[]; incomplete: unknown[] }> } }).axe;
      const opts = only?.length ? { runOnly: { type: "rule", values: only } } : { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] };
      const res = await axe.run(document, opts);
      return {
        violations: res.violations.map((v) => ({ rule: v.id, impact: (v.impact ?? "minor") as string, help: v.help, helpUrl: v.helpUrl, wcag: v.tags.filter((t) => /^wcag\d/.test(t)),
          nodes: v.nodes.slice(0, 10).map((n) => ({ target: n.target.map(String).join(" "), html: n.html.slice(0, 200) })) })),
        passes: res.passes.length, incomplete: res.incomplete.length,
      };
    }, o.rules ?? null);
    return { ...(r as Omit<A11yResult, "ms">), ms: Date.now() - t0 };
  } catch (e) { return { violations: [], passes: 0, incomplete: 0, ms: Date.now() - t0, error: (e as Error).message.split("\n")[0].slice(0, 200) }; }
}

/** Sorts impacts: critical first. */
export const impactRank: Record<Impact, number> = { critical: 4, serious: 3, moderate: 2, minor: 1 };
