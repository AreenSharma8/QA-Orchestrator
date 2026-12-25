import type { BrowserContext, Page } from "playwright";

export interface RemovalResult { tag: string; page: string; removed: boolean; note: string }

/** Visits each page and removes the test records (a delete control in the same row/list item as the tag). */
export async function removeTestRecords(ctx: BrowserContext, pages: string[], tags: string[]): Promise<RemovalResult[]> {
  const out: RemovalResult[] = [];
  const page: Page = await ctx.newPage();
  try {
    for (const tag of tags) {
      let seen = false;
      for (const url of pages) {
        // A duplicate leaves several copies: delete while a copy is still shown here (bounded, so a stuck control cannot loop).
        let seenHere = false;
        for (let round = 0; round < 6; round++) {
          if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 }).then(() => true, () => false))) break;
          const item = page.locator("li, tr, article, div, p").filter({ hasText: tag }).last();
          if (!(await item.count())) break;
          seenHere = true; seen = true;
          const del = item.locator('button, input[type="submit"], a').filter({ hasText: /delete|remove|cancel/i }).first();
          if (!(await del.count())) { out.push({ tag, page: new URL(url).pathname, removed: false, note: "shown, but no delete control next to it: remove by hand" }); break; }
          await Promise.all([page.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => {}), del.click({ timeout: 4_000 }).catch(() => {})]);
          await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
        }
        if (!seenHere) continue;
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 }).catch(() => {});
        if ((await page.content().catch(() => "")).includes(tag)) out.push({ tag, page: new URL(url).pathname, removed: false, note: "still shown after deleting: remove by hand" });
        else out.push({ tag, page: new URL(url).pathname, removed: true, note: "removed" });
      }
      // Not shown on any page: a value the server accepted but did not keep where the run can see. Not a leftover.
      if (!seen) out.push({ tag, page: "", removed: true, note: "not shown on any page (not kept where the run can see)" });
    }
  } finally { await page.close().catch(() => {}); }
  return out;
}

