/**
 * Requirements traceability (gap 6). A QA tester checks each requirement against a test and flags the ones no test
 * covers. The owner gives a list of requirements; the run matches each to the tests, defects and pages it produced, and
 * reports, per requirement, whether a test covers it and whether that test passed — and which requirements have no test.
 *
 * Matching is by shared significant words between the requirement and each piece of evidence (a test case name, a
 * defect title, a page path), so it needs no ids in common. It is deliberate about noise: a match needs two shared
 * words, or one distinctive word (six letters or more). Everything here is pure and testable.
 */

export interface Requirement { id: string; text: string }
export interface Evidence {
  tests: { id?: string; name: string; passed: boolean }[];
  defects: { title: string }[];
  pages: string[];
}
export type TraceStatus = "covered" | "covered_failing" | "not_covered";
export interface TraceRow { id: string; text: string; status: TraceStatus; tests: string[]; defects: string[]; pages: string[] }
export interface TraceResult { rows: TraceRow[]; total: number; covered: number; failing: number; notCovered: number; percentCovered: number | undefined }

const STOP = new Set("the a an and or of to for in on at is are be can must should will with by from as it its that this each all any no not when then into onto via they them their our your you we have has".split(/\s+/));

/** Significant words of a phrase (lower case, de-duplicated, stopwords and short words dropped). Pure. */
export function words(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ")) {
    const t = w.trim();
    if (t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t)) out.add(t.replace(/s$/, "")); // crude singular, so "orders" ~ "order"
  }
  return out;
}

/** Whether a requirement and an evidence phrase are about the same thing. Pure. */
export function related(reqWords: Set<string>, phrase: string): boolean {
  const pw = words(phrase);
  let shared = 0, distinctive = false;
  for (const w of reqWords) if (pw.has(w)) { shared++; if (w.length >= 6) distinctive = true; }
  return shared >= 2 || distinctive;
}

/**
 * Parses the owner's requirements text. One requirement per non-empty line. A leading id is kept when present
 * (REQ-12, R3, FR-1, 2.1, or "4)"), otherwise REQ-<n> is assigned. A bullet marker is stripped.
 */
export function parseRequirements(text: string): Requirement[] {
  const out: Requirement[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim().replace(/^[-*•\u2022]\s+/, "");
    if (!line || line.length < 3) continue;
    const m = /^(\[?)([A-Za-z]{1,6}[-_]?\d+(?:\.\d+)*|\d+(?:\.\d+)+)\]?\s*[:.)\-–]\s+(.*)$/.exec(line);
    // No id on the line: number it by its position, so unlabelled requirements read REQ-1, REQ-2, … in order.
    if (m && m[3].trim().length >= 3) out.push({ id: m[2].toUpperCase().replace(/_/g, "-"), text: m[3].trim().slice(0, 300) });
    else out.push({ id: `REQ-${out.length + 1}`, text: line.slice(0, 300) });
  }
  // Unique ids: a duplicate id (or a plain line after an id'd block) gets a suffix so each row is addressable.
  const seen = new Map<string, number>();
  for (const r of out) { const c = (seen.get(r.id) ?? 0) + 1; seen.set(r.id, c); if (c > 1) r.id = `${r.id}#${c}`; }
  return out;
}

/** The traceability matrix: each requirement matched to the tests, defects and pages that relate to it. Pure. */
export function trace(requirements: Requirement[], ev: Evidence): TraceResult {
  const rows: TraceRow[] = requirements.map((r) => {
    const rw = words(r.text);
    const tests = ev.tests.filter((t) => related(rw, t.name));
    const defects = ev.defects.filter((d) => related(rw, d.title)).map((d) => d.title);
    const pages = ev.pages.filter((p) => related(rw, p.replace(/[/_-]+/g, " ")));
    const status: TraceStatus = tests.some((t) => !t.passed) || defects.length ? "covered_failing" : tests.length ? "covered" : "not_covered";
    return { id: r.id, text: r.text, status, tests: tests.map((t) => t.id ? `${t.id} ${t.name}`.slice(0, 120) : t.name.slice(0, 120)), defects: defects.slice(0, 8), pages: pages.slice(0, 8) };
  });
  const covered = rows.filter((r) => r.status === "covered").length;
  const failing = rows.filter((r) => r.status === "covered_failing").length;
  const notCovered = rows.filter((r) => r.status === "not_covered").length;
  return { rows, total: rows.length, covered, failing, notCovered, percentCovered: rows.length ? Math.round(((covered + failing) / rows.length) * 1000) / 10 : undefined };
}
