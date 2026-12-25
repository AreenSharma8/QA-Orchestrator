/**
 * Exploratory testing notes (gap 11). A human exploratory tester works to session charters (a mission per area) and
 * leaves notes a reviewer can follow. The AI run explores widely but left only a raw step log. This turns the run's
 * own record — the pages it reached, the modules it ran, the steps it emitted and the defects it found — into an
 * auditable exploratory session: a charter per area of the site, and a timeline of the notable observations.
 *
 * Everything here is pure, so the same run always yields the same notes.
 */

export interface StepNote { text: string; status: "info" | "pass" | "fail" | "warn"; at: string }
export interface ExplorationInput {
  target: string;
  pages: string[];               // page paths the run reached
  modules: { id: string; label: string; ran: boolean }[];
  steps: StepNote[];
  defects: { title: string; page?: string }[];
}
export interface Charter { area: string; mission: string; pages: string[]; modules: string[]; findings: number; coverage: "explored" | "partial" | "not reached" }
export interface TimelineEntry { at: string; kind: "area" | "finding" | "milestone"; note: string }
export interface Exploration { charters: Charter[]; timeline: TimelineEntry[]; areas: number; notesCount: number; summary: string }

/** The area a path belongs to: its first meaningful segment, or "home" for the root. Pure. */
export function areaOf(path: string): string {
  let p = path; try { p = new URL(path, "http://x").pathname; } catch { /* already a path */ }
  const seg = p.split("/").filter(Boolean)[0];
  if (!seg) return "home";
  // Group account-ish and shop-ish areas so the charters read like a tester's areas, not one per URL.
  if (/^(account|accounts|profile|settings|me|users?|dashboard)$/i.test(seg)) return "account";
  if (/^(admin|manage|manager|staff|backoffice|cms)$/i.test(seg)) return "admin";
  if (/^(cart|checkout|orders?|order-history|billing|payment)$/i.test(seg)) return "checkout & orders";
  if (/^(products?|shop|catalog|category|categories|item|items|p)$/i.test(seg)) return "catalogue";
  if (/^(login|signin|sign-in|signup|register|auth|forgot|reset)$/i.test(seg)) return "sign-in & sign-up";
  if (/^(search|results)$/i.test(seg)) return "search";
  if (/^(contact|support|help|about|faq|blog|news|terms|privacy)$/i.test(seg)) return "content & info";
  return seg.toLowerCase().replace(/[-_]+/g, " ").slice(0, 24);
}

/** A short mission for an area. Pure. */
function missionFor(area: string): string {
  const m: Record<string, string> = {
    "home": "Explore the landing page, its navigation and the first impression a visitor gets.",
    "account": "Explore the signed-in account area: profile, settings and the user's own data.",
    "admin": "Explore the administrator area and confirm it is not reachable by a regular visitor.",
    "checkout & orders": "Explore the cart, checkout and order history without completing a real payment.",
    "catalogue": "Explore product and category pages, listings, filters and product detail.",
    "sign-in & sign-up": "Explore the sign-in, sign-up and password-reset forms and their validation.",
    "search": "Explore search: queries, empty results, and how input is handled.",
    "content & info": "Explore the informational pages: contact, help, about and policies.",
  };
  return m[area] ?? `Explore the "${area}" area of the site, its pages, controls and forms.`;
}

const FINDING = /·.*\b(fail|failed|broken|error|accept|open|reflected|leak|unescaped|no test|without|differs|duplicate|still|returns another)/i;

/** Builds the exploratory session from the run's record. Pure. */
export function buildExploration(inp: ExplorationInput): Exploration {
  const byArea = new Map<string, { pages: Set<string>; findings: number }>();
  for (const p of inp.pages) { const a = areaOf(p); const e = byArea.get(a) ?? { pages: new Set(), findings: 0 }; e.pages.add((() => { try { return new URL(p, "http://x").pathname; } catch { return p; } })()); byArea.set(a, e); }
  for (const d of inp.defects) { const a = areaOf(d.page ?? "/"); const e = byArea.get(a) ?? { pages: new Set(), findings: 0 }; e.findings++; byArea.set(a, e); }
  const ranModules = inp.modules.filter((m) => m.ran).map((m) => m.label);
  const charters: Charter[] = [...byArea.entries()].sort((a, b) => b[1].pages.size - a[1].pages.size).map(([area, e]) => ({
    area, mission: missionFor(area), pages: [...e.pages].sort().slice(0, 20), modules: ranModules,
    findings: e.findings, coverage: e.pages.size === 0 ? "not reached" : e.pages.size >= 2 ? "explored" : "partial",
  }));
  // Timeline: each area opened (first page), each finding, and the milestones (steps that mark a module or a pass/fail).
  const timeline: TimelineEntry[] = [];
  const openedAreas = new Set<string>();
  for (const s of inp.steps) {
    if (FINDING.test(s.text) && (s.status === "fail" || s.status === "warn")) timeline.push({ at: s.at, kind: "finding", note: s.text.slice(0, 200) });
    else if (/^(Module \d|Open the site|Explore ·|Scan profile)/.test(s.text)) {
      const label = s.text.slice(0, 120);
      if (!openedAreas.has(label)) { openedAreas.add(label); timeline.push({ at: s.at, kind: "milestone", note: label }); }
    }
  }
  for (const c of charters) timeline.push({ at: "", kind: "area", note: `${c.area}: ${c.pages.length} page(s), ${c.findings} finding(s) — ${c.mission}` });
  const notable = timeline.filter((t) => t.kind === "finding").length;
  return { charters, timeline, areas: charters.length, notesCount: timeline.length,
    summary: `${charters.length} area(s) explored across ${inp.pages.length} page(s); ${ranModules.length} testing module(s) run; ${notable} notable observation(s) and ${inp.defects.length} defect(s) recorded.` };
}
