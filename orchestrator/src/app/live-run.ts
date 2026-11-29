import fs from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page, type Request } from "playwright";
import { isPrivateHost } from "../scope.ts";
import { isIrreversible, NAME_SHIM } from "../discovery/discover.ts";
import type { Defect, LiveEvent, NetEntry } from "./bus.ts";
import { scrubHar, scrubHeaders, scrubText } from "./scrub.ts";
import type { Plan } from "./intake.ts";

/**
 * Deterministic live run for a confirmed intake plan (Week 2). Streams CDP screencast frames, every network
 * request (with payloads, scrubbed) and defects as they happen; records a full HAR. Never clicks anything that
 * looks irreversible, never leaves the target site for top-level navigation, and never places an order.
 */
export interface Profile { name: string; width: number; height: number; mobile: boolean }
export const PROFILES: Profile[] = [
  { name: "desktop", width: 1440, height: 900, mobile: false },
  { name: "laptop", width: 1280, height: 800, mobile: false },
  { name: "tablet", width: 768, height: 1024, mobile: true },
  { name: "mobile", width: 390, height: 844, mobile: true },
];
export interface RunInput {
  target: string; plan: Plan; outDir: string; profile: Profile;
  credentials?: { username: string; password: string };
  isCancelled: () => Promise<boolean>; emit: (e: LiveEvent) => void; deadline: number;
}
export interface RunSummary {
  outcome: "completed" | "defect_detected" | "cancelled" | "failed"; startedAt: string; finishedAt: string; durationMs: number;
  pages: string[]; requests: number; failedRequests: number; defects: number; har?: string; final?: string; error?: string;
  steps: { text: string; status: string; at: string }[]; login?: "passed" | "failed" | "skipped"; profile: string;
}
class Cancelled extends Error {}
const BODY_LIMIT = 64 * 1024;
const SLOW_MS = Number(process.env.QA_SLOW_PAGE_MS ?? 10_000); // page counts as slow when requests have not settled by then
const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;

export async function liveRun(inp: RunInput): Promise<RunSummary> {
  const t0 = Date.now(), startedAt = new Date().toISOString();
  fs.mkdirSync(path.join(inp.outDir, "shots"), { recursive: true });
  const secrets = inp.credentials ? [inp.credentials.username, inp.credentials.password] : [];
  const target = new URL(inp.target), site = target.hostname.replace(/^www\./, "");
  const allowPrivate = process.env.QA_ALLOW_PRIVATE === "1";
  const steps: RunSummary["steps"] = [], net: NetEntry[] = [], defects: Defect[] = [], pages = new Set<string>();
  const seen = new Set<string>(); let shots = 0, reqId = 0, lastFrame = 0, login: RunSummary["login"] = "skipped";
  const step = (text: string, status: "info" | "pass" | "fail" | "warn" = "info") => { const s = { text, status, at: new Date().toISOString() }; steps.push(s); inp.emit({ type: "step", ...s }); };
  const onSite = (u: string) => { try { const h = new URL(u).hostname.replace(/^www\./, ""); return h === site || h.endsWith(`.${site}`); } catch { return false; } };

  const browser = await chromium.launch({ headless: true });
  const harTmp = path.join(inp.outDir, "network.raw.har");
  let context: BrowserContext | undefined, page: Page | undefined;
  const checkpoint = async () => { if (Date.now() > inp.deadline) throw new Error("run exceeded its time limit"); if (await inp.isCancelled()) throw new Cancelled("cancelled"); };

  async function defect(d: Omit<Defect, "id" | "at" | "url"> & { url?: string }, shot = true) {
    const key = `${d.kind}|${d.title}`;
    if (seen.has(key)) return; seen.add(key);
    const full: Defect = { ...d, id: `D${defects.length + 1}`, at: new Date().toISOString(), url: d.url ?? page?.url() ?? inp.target };
    if (shot && page && shots < 25) { const f = `shots/${full.id}.png`; await page.screenshot({ path: path.join(inp.outDir, f) }).then(() => { full.screenshot = f; shots++; }).catch(() => {}); }
    defects.push(full); inp.emit({ type: "defect", defect: full });
    fs.appendFileSync(path.join(inp.outDir, "defects.jsonl"), JSON.stringify(full) + "\n");
  }

  try {
    context = await browser.newContext({
      viewport: { width: inp.profile.width, height: inp.profile.height }, isMobile: inp.profile.mobile, hasTouch: inp.profile.mobile,
      locale: "en-US", timezoneId: "UTC", recordHar: { path: harTmp, content: "embed", mode: "full" },
    });
    await context.addInitScript(NAME_SHIM);
    await context.route("**/*", (route) => {
      const r = route.request(); let host = "";
      try { host = new URL(r.url()).hostname; } catch { return route.continue(); }
      if (/^(data|blob):/.test(r.url())) return route.continue();
      if (isPrivateHost(host) && !allowPrivate) return route.abort("blockedbyclient");
      if (r.isNavigationRequest() && r.frame() === page?.mainFrame() && !onSite(r.url())) { step(`Blocked navigation away from the target: ${r.url()}`, "warn"); return route.abort("blockedbyclient"); }
      return route.continue();
    });
    page = await context.newPage();
    const started = new Map<Request, number>();
    page.on("request", (r) => started.set(r, Date.now()));
    /** One recorder for finished and failed requests. A response can exist on a "failed" request when the page navigates before reading the body. */
    const record = async (r: Request, failure?: string) => {
      const resp = await r.response().catch(() => null);
      const type = r.resourceType(), status = resp?.status() ?? 0, mime = resp?.headers()["content-type"] ?? "";
      const e: NetEntry = { id: ++reqId, method: r.method(), url: scrubText(r.url(), secrets)!, status, type, ms: Date.now() - (started.get(r) ?? Date.now()), startedAt: new Date(started.get(r) ?? Date.now()).toISOString(), mime };
      if (failure) e.failure = failure;
      started.delete(r);
      const api = type === "xhr" || type === "fetch";
      if (api || status >= 400 || status === 0) {
        e.requestHeaders = scrubHeaders(await r.allHeaders().catch(() => r.headers()), secrets);
        const pd = r.postData(); if (pd) e.requestBody = scrubText(pd.slice(0, BODY_LIMIT), secrets);
        if (resp) {
          e.responseHeaders = scrubHeaders(await resp.allHeaders().catch(() => resp.headers()), secrets);
          if (TEXTUAL.test(mime) || status >= 400) { const t = await resp.text().catch(() => undefined); if (t !== undefined) e.responseBody = scrubText(t.slice(0, BODY_LIMIT), secrets); }
        }
      }
      net.push(e); inp.emit({ type: "net", entry: e });
      fs.appendFileSync(path.join(inp.outDir, "network.jsonl"), JSON.stringify(e) + "\n"); // lets a viewer who reloads mid-run catch up
      const where = `${e.method} ${new URL(r.url()).pathname}`;
      if (status >= 500) await defect({ kind: "http_5xx", title: `HTTP ${status} from ${where}`, detail: (e.responseBody ?? "").slice(0, 500), requestId: e.id });
      else if (status >= 400 && (type === "document" || (api && status !== 401))) await defect({ kind: "http_4xx", title: `HTTP ${status} from ${where}`, detail: (e.responseBody ?? "").slice(0, 500), requestId: e.id });
      else if (!resp && failure && !/BLOCKED_BY_CLIENT|ERR_ABORTED/.test(failure)) await defect({ kind: "request_failed", title: `Request failed: ${where}`, detail: failure, requestId: e.id }, false);
    };
    page.on("requestfinished", (r) => void record(r));
    page.on("requestfailed", (r) => void record(r, r.failure()?.errorText ?? "failed"));
    page.on("console", (m) => { if (m.type() === "error" && !/ERR_BLOCKED_BY_CLIENT/.test(m.text())) void defect({ kind: "console_error", title: `Console error: ${scrubText(m.text(), secrets)!.slice(0, 120)}`, detail: scrubText(m.text(), secrets)!.slice(0, 2000) }, false); });
    page.on("pageerror", (err) => void defect({ kind: "page_error", title: `Uncaught exception: ${err.message.slice(0, 120)}`, detail: (err.stack ?? err.message).slice(0, 2000) }));
    page.on("framenavigated", (f) => { if (f === page!.mainFrame()) { pages.add(f.url()); inp.emit({ type: "nav", url: scrubText(f.url(), secrets)! }); } });

    const cdp = await context.newCDPSession(page);
    cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number }) => {
      cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      const now = Date.now(); if (now - lastFrame < 120) return; lastFrame = now; // ~8 fps is enough to watch
      inp.emit({ type: "frame", data: f.data });
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 });

    // ---------------- steps ----------------
    const open = async (url: string, label: string) => {
      await checkpoint();
      const t = Date.now();
      const r = await page!.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e: Error) => { step(`${label}: ${e.message.split("\n")[0]}`, "fail"); return null; });
      const dom = Date.now() - t;
      const idle = await page!.waitForLoadState("networkidle", { timeout: 15_000 }).then(() => true, () => false);
      const settled = Date.now() - t;
      if (!r) return r;
      const asked = new URL(url).pathname, now = new URL(page!.url()).pathname;
      step(`${label}: ${asked}${now !== asked ? ` → redirected to ${now}` : ""} (HTTP ${r.status()}, page ready in ${(dom / 1000).toFixed(1)} s, ${idle ? `network settled in ${(settled / 1000).toFixed(1)} s` : "network still busy after 15 s"})`, r.status() >= 400 ? "fail" : "pass");
      if (!idle || settled > SLOW_MS) {
        const slowest = net.filter((n) => Date.parse(n.startedAt) >= t).sort((a, b) => b.ms - a.ms)[0];
        await defect({ kind: "check_failed", title: `Slow page: ${now}`, requestId: slowest?.id,
          detail: `Opening ${url} took ${(settled / 1000).toFixed(1)} s until network requests settled (${idle ? "settled" : "still loading"}; limit ${SLOW_MS / 1000} s). Page ready (DOMContentLoaded) after ${(dom / 1000).toFixed(1)} s.${slowest ? ` Slowest request: ${slowest.method} ${slowest.url} (${(slowest.ms / 1000).toFixed(1)} s, HTTP ${slowest.status}).` : ""}` }, false);
      }
      return r;
    };
    const scrollThrough = async () => {
      for (let i = 0; i < 40; i++) {
        await checkpoint();
        const done = await page!.evaluate(() => { window.scrollBy(0, Math.round(window.innerHeight * 0.6)); return window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4; }).catch(() => true);
        await page!.waitForTimeout(350);
        if (done) break;
      }
      await page!.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {});
      const broken = await page!.evaluate(() => Array.from(document.images).filter((im) => im.complete && im.naturalWidth === 0 && im.src && !im.src.startsWith("data:")).map((im) => im.currentSrc || im.src).slice(0, 5)).catch(() => [] as string[]);
      if (broken.length) await defect({ kind: "check_failed", title: `Broken image on ${new URL(page!.url()).pathname}`, detail: broken.join("\n") });
      await page!.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    };
    const safeClick = async (loc: ReturnType<Page["locator"]>, what: string) => {
      const text = ((await loc.innerText().catch(() => "")) || (await loc.getAttribute("aria-label").catch(() => "")) || (await loc.getAttribute("value").catch(() => "")) || "").trim();
      if (isIrreversible(text)) { step(`Did not click "${text}" (${what}): looks irreversible`, "warn"); return false; }
      await loc.click({ timeout: 10_000 });
      await page!.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      return true;
    };

    const home = await open(inp.target, "Opened the target");
    if (!home) throw new Error("the target did not load");
    if (home.status() >= 400) await defect({ kind: "http_4xx", title: `Target returned HTTP ${home.status()}`, detail: "" });

    if (inp.plan.flows.includes("public")) {
      step("Scrolling the home page and checking images");
      await scrollThrough();
      const links = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLAnchorElement>("header a[href], nav a[href], footer a[href], a[href]")).map((a) => ({ href: a.href, text: (a.innerText || "").trim() }))).catch(() => []);
      const picks = [...new Map(links.filter((l) => onSite(l.href) && !/log ?out|sign ?out|delete|unsubscribe/i.test(l.text + l.href) && !/\.(pdf|zip|png|jpe?g)$/i.test(l.href))
        .map((l) => { const u = new URL(l.href); u.hash = ""; return [u.pathname, u.toString()] as const; })).entries()]
        .filter(([p]) => p !== target.pathname && p !== "/").slice(0, 4);
      // Links that redirect to a page already checked (e.g. everything -> /login when signed out) are not re-scrolled.
      const checked = new Set([new URL(page.url()).pathname]);
      for (const [, url] of picks) {
        await open(url, "Opened");
        const now = new URL(page.url()).pathname;
        if (checked.has(now)) { step(`Skipped re-checking ${now} (already checked)`); continue; }
        checked.add(now); await scrollThrough();
      }
    }

    if (inp.plan.flows.includes("auth")) {
      await checkpoint();
      step("Looking for the login form");
      await open(inp.target, "Back to the start page");
      const loginLink = page.locator("a[href*='login' i], a[href*='signin' i], a:has-text('Login'), a:has-text('Log in'), a:has-text('Sign in')").first();
      if (!(await page.locator("input[type=password]").count()) && await loginLink.count()) await safeClick(loginLink, "login link").catch(() => {});
      if (!(await page.locator("input[type=password]").count())) await open(new URL("/login", target).toString(), "Tried /login");
      const pw = page.locator("input[type=password]").first();
      if (!(await pw.count())) { step("No login form found", "fail"); await defect({ kind: "check_failed", title: "Login form not found", detail: "No password field on the start page, behind a login link, or at /login" }); login = "failed"; }
      else {
        step("Login form found", "pass");
        if (!inp.credentials) step("No test account in the plan: login not attempted");
        else {
          const form = page.locator("form").filter({ has: pw }).first();
          const scope = (await form.count()) ? form : page.locator("body");
          const user = scope.locator("input[type=email], input[name*=email i], input[autocomplete=username], input[type=text]").first();
          await user.fill(inp.credentials.username); await pw.fill(inp.credentials.password);
          step("Filled the test account (values hidden)");
          const before = page.url();
          const submit = scope.locator("button[type=submit], input[type=submit], button:has-text('Log in'), button:has-text('Login'), button:has-text('Sign in')").first();
          if (await submit.count()) await safeClick(submit, "login button"); else await pw.press("Enter");
          await page.waitForTimeout(2500); await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
          const stillForm = await page.locator("input[type=password]").isVisible().catch(() => false);
          if (!stillForm || page.url() !== before) { login = "passed"; step(`Logged in with the test account (now at ${new URL(page.url()).pathname})`, "pass"); }
          else { login = "failed"; step("Login with the test account did not succeed", "fail"); await defect({ kind: "check_failed", title: "Login with the test account failed", detail: `Still on ${page.url()} with the password field visible after submitting.` }); }
        }
      }
    }

    if (inp.plan.flows.includes("journey")) {
      await checkpoint();
      if (inp.credentials && login !== "passed") step("Shopping journey skipped: login did not succeed", "warn");
      else {
        await open(inp.target, "Back to the start page");
        const product = page.locator("a[href*='product' i], a[href*='/p/'], a[href*='item' i]").first();
        if (!(await product.count())) step("No product link found on the start page", "warn");
        else {
          await safeClick(product, "product"); step(`Opened a product: ${new URL(page.url()).pathname}`, "pass");
          const size = page.locator("button").filter({ hasText: /^\s*(XS|S|M|L|XL|XXL|\d{1,2})\s*$/ }).first();
          if (await size.count()) { await safeClick(size, "size"); step(`Selected size ${(await size.innerText()).trim()}`, "pass"); }
          const add = page.locator("button").filter({ hasText: /add to (cart|bag)/i }).first();
          if (!(await add.count())) step("No Add to cart button", "warn");
          else {
            await safeClick(add, "add to cart"); await page.waitForTimeout(1500); step("Clicked Add to cart", "pass");
            const cart = page.locator("a[href*='cart' i]").first();
            if (await cart.count()) await safeClick(cart, "cart"); else await open(new URL("/cart", target).toString(), "Opened /cart");
            const hasTotal = await page.getByText(/total|subtotal/i).first().isVisible().catch(() => false);
            step(hasTotal ? "Cart shows a total" : "Cart page has no visible total", hasTotal ? "pass" : "fail");
            if (!hasTotal) await defect({ kind: "check_failed", title: "Cart has no visible total after Add to cart", detail: page.url() });
            step("Stopped at the cart: checkout and placing orders are not automated by the live runner", "info");
          }
        }
      }
    }
    if (inp.plan.expected) step(`Noted for the AI agent (Week 3): "${inp.plan.expected}"`, "info");
    await page.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
    await cdp.send("Page.stopScreencast").catch(() => {});
    return await finish(defects.length ? "defect_detected" : "completed");
  } catch (e) {
    const cancelled = e instanceof Cancelled;
    step(cancelled ? "Run cancelled" : `Run stopped: ${(e as Error).message.split("\n")[0]}`, cancelled ? "warn" : "fail");
    await page?.screenshot({ path: path.join(inp.outDir, "final.png") }).catch(() => {});
    return await finish(cancelled ? "cancelled" : "failed", cancelled ? undefined : (e as Error).message.split("\n")[0]);
  }

  async function finish(outcome: RunSummary["outcome"], error?: string): Promise<RunSummary> {
    await context?.close().catch(() => {}); await browser.close().catch(() => {});
    let har: string | undefined;
    if (fs.existsSync(harTmp)) {
      const raw = JSON.parse(fs.readFileSync(harTmp, "utf8"));
      fs.writeFileSync(path.join(inp.outDir, "network.har"), JSON.stringify(scrubHar(raw, secrets)));
      fs.rmSync(harTmp); har = "network.har";
    }
    fs.writeFileSync(path.join(inp.outDir, "network.json"), JSON.stringify(net));
    fs.writeFileSync(path.join(inp.outDir, "defects.json"), JSON.stringify(defects, null, 2));
    for (const f of ["network.jsonl", "defects.jsonl"]) fs.rmSync(path.join(inp.outDir, f), { force: true });
    const s: RunSummary = {
      outcome, startedAt, finishedAt: new Date().toISOString(), durationMs: Date.now() - t0, pages: [...pages].map((p) => scrubText(p, secrets)!),
      requests: net.length, failedRequests: net.filter((n) => n.status >= 400 || n.status === 0).length, defects: defects.length,
      har, final: fs.existsSync(path.join(inp.outDir, "final.png")) ? "final.png" : undefined, error, steps, login, profile: inp.profile.name,
    };
    fs.writeFileSync(path.join(inp.outDir, "summary.json"), JSON.stringify(s, null, 2));
    return s;
  }
}
