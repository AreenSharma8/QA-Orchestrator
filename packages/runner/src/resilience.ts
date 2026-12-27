import type { BrowserContext, Page, Route } from "playwright";

/**
 * Reliability and resilience (spec P2), the safe part: faults are simulated INSIDE the browser with request
 * interception, so the site's servers never see a bad request (a failed call is answered by the browser itself, and a
 * blocked third party is simply not fetched). Each scenario reloads one page in its own tab:
 * - api_errors: every call to the site's own API (fetch/XHR) answers 503;
 * - api_timeout: the site's API calls never answer (held for the whole scenario);
 * - third_party_down: every request to another site (CDNs, analytics, chat, fonts) fails.
 * The page must keep working for the user: it still shows content (`still_renders`), throws no uncaught error
 * (`no_uncaught_errors`), and is not left blank. Whether it explains the failure (an error or retry message) is
 * recorded as `explains_failure`, a recommendation. Service-level faults (a database or queue going down) need the
 * owner's staging tools and are not done here.
 */
export type Scenario = "api_errors" | "api_timeout" | "third_party_down";
export interface ScenarioResult { scenario: Scenario; path: string; intercepted: number; assertions: { id: string; expected: string; actual: string; passed: boolean; advisory?: boolean }[]; error?: string }

const DESCR: Record<Scenario, string> = { api_errors: "the site's API answers 503", api_timeout: "the site's API never answers", third_party_down: "every other site (CDN, analytics, chat, fonts) fails" };
const ERROR_TEXT = /error|went wrong|try again|unavailable|failed|could not|can.t load|offline|retry/i;

export async function runScenario(context: BrowserContext, url: string, scenario: Scenario, o: { settleMs?: number } = {}): Promise<ScenarioResult> {
  const page: Page = await context.newPage(), site = new URL(url).hostname.replace(/^www\./, ""), path = new URL(url).pathname;
  const own = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return true; } };
  let intercepted = 0; const held: Route[] = [], errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 140)));
  try {
    await page.route("**/*", async (route) => {
      const r = route.request(), api = ["fetch", "xhr"].includes(r.resourceType());
      if ((scenario === "api_errors" || scenario === "api_timeout") && api && own(r.url())) {
        intercepted++;
        if (scenario === "api_errors") return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"service unavailable (simulated by the QA run)"}' });
        held.push(route); return; // never answered while the scenario runs
      }
      if (scenario === "third_party_down" && !own(r.url()) && !r.url().startsWith("data:")) { intercepted++; return route.abort("connectionrefused"); }
      return route.continue();
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(o.settleMs ?? 4000);
    const s = await page.evaluate(() => ({ text: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim() })).catch(() => ({ text: "" }));
    const notice = ERROR_TEXT.test(s.text);
    return { scenario, path, intercepted, assertions: [
      { id: "still_renders", expected: `the page still shows content when ${DESCR[scenario]}`, actual: `${s.text.length} characters of text`, passed: s.text.length >= 40 },
      { id: "no_uncaught_errors", expected: "no uncaught script error", actual: errors.length ? errors.slice(0, 2).join(" | ") : "none", passed: !errors.length },
      { id: "explains_failure", expected: "a message tells the user something failed (recommendation)", actual: intercepted ? (notice ? "an error or retry message is shown" : "no message about the failure") : "nothing was intercepted", passed: notice || !intercepted, advisory: true },
    ] };
  } catch (e) {
    return { scenario, path, intercepted, assertions: [], error: (e as Error).message.split("\n")[0].slice(0, 160) };
  } finally {
    for (const r of held) await r.abort("timedout").catch(() => {});
    await page.close().catch(() => {});
  }
}

/** The scenarios on the listed pages (the start page by default), one tab at a time. */
export async function resilienceCheck(context: BrowserContext, urls: string[], o: { scenarios?: Scenario[]; settleMs?: number; deadline?: number } = {}): Promise<ScenarioResult[]> {
  const out: ScenarioResult[] = [];
  for (const u of urls) for (const s of o.scenarios ?? ["api_errors", "api_timeout", "third_party_down"]) {
    if (o.deadline && Date.now() > o.deadline) return out;
    out.push(await runScenario(context, u, s, o));
  }
  return out;
}
