/**
 * Keyset pages: the cursor holds the last row's sort values, so a page costs the same however far back it is, and rows
 * added meanwhile neither repeat nor hide any. Queries fetch one row more than the page and select "cur" (the sort
 * timestamp as text: JS dates lose the microseconds).
 */
export interface Page<T> { items: T[]; next: string | null }
export function pageOf<T extends { id: string; cur: string }>(rows: T[], limit: number): Page<Omit<T, "cur">> {
  const page = rows.slice(0, limit), last = page.at(-1);
  return { items: page.map(({ cur: _c, ...r }) => r), next: rows.length > limit && last ? Buffer.from(JSON.stringify([last.cur, last.id])).toString("base64url") : null };
}
export function readCursor(c: string): { at: string; id: string } {
  try {
    const [at, id] = JSON.parse(Buffer.from(c, "base64url").toString()) as unknown[];
    if (typeof at === "string" && typeof id === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:\d\d){0,2}$/.test(at)) return { at, id };
  } catch { /* below */ }
  throw Object.assign(new Error("this page link is not valid"), { status: 400 });
}
/** The page size asked for: 1 to 200. Undefined when the caller did not ask for pages. */
export function pageSize(v: string | undefined, d = 50): number { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(200, n) : d; }
