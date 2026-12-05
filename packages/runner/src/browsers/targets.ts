import { chromium, firefox, webkit, _android, type Browser, type BrowserContext, type BrowserType } from "playwright";
import { createRequire } from "node:module";
import { registerSecrets } from "@qa/core/redaction.ts";
import { assertInScope } from "@qa/core/scope.ts";
import type { Scope } from "@qa/core/types.ts";

/**
 * Browser targets (Phase 9): every browser a run can use, from one interface, the browser-side slot next to the
 * sandbox Runner. A target is opened by its provider and gives back a Playwright Browser (or a context, for a device).
 *
 *   bundled    Playwright's own Chromium, Firefox and WebKit builds on this machine (what earlier phases used)
 *   installed  real branded browsers installed on this machine: Google Chrome, Microsoft Edge (and their beta channels)
 *   server     a Playwright browser server on another machine: a Windows, macOS or Linux VM you run
 *              (`npx playwright run-server --port 3000`), listed in QA_BROWSER_SERVERS
 *   cloud      device providers over their Playwright endpoints: BrowserStack and LambdaTest (real Windows and macOS
 *              machines, Safari's engine on macOS, Chrome on real Android phones), with keys from the environment
 *
 * Not possible through Playwright at all: Safari on iOS (needs Appium / WebDriver). That target is listed as
 * unavailable with the reason, so a config that asks for it says why instead of silently testing something else.
 */
export type Engine = "chromium" | "firefox" | "webkit";
export type TargetKind = "bundled" | "installed" | "server" | "cloud";
export interface BrowserTarget {
  id: string;            // used in configs, baselines, findings: "chromium", "chrome", "server:mac", "browserstack:safari-macos"
  label: string;         // what a person reads
  engine: Engine;
  os: string;            // "windows", "macos", "linux", "android", "ios"
  kind: TargetKind;
  real: boolean;         // a browser people actually use (branded app, or a real device), not Playwright's test build
  device?: boolean;      // a phone: opened as a device, not a desktop window
}
export interface OpenedTarget { browser?: Browser; context?: (opts: Parameters<Browser["newContext"]>[0]) => Promise<BrowserContext>; version: string; close: () => Promise<void> }
export interface BrowserProvider {
  kind: TargetKind;
  targets(): BrowserTarget[];
  available(t: BrowserTarget): Promise<{ ok: boolean; reason?: string }>;
  open(t: BrowserTarget, o: { proxy?: string }): Promise<OpenedTarget>;
}

const ENGINES: Record<Engine, BrowserType> = { chromium, firefox, webkit };
export const HOST_OS = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const launchOpts = (proxy?: string) => ({ headless: true, ...(proxy ? { proxy: { server: proxy } } : {}) });
const wrap = (b: Browser): OpenedTarget => ({ browser: b, version: b.version(), close: () => b.close().catch(() => {}) });

// ---- bundled: Playwright's builds ----
const bundled: BrowserProvider = {
  kind: "bundled",
  targets: () => (["chromium", "firefox", "webkit"] as Engine[]).map((e) => ({ id: e, label: `Playwright ${e} on ${HOST_OS}`, engine: e, os: HOST_OS, kind: "bundled", real: false })),
  available: async (t) => { try { const b = await ENGINES[t.engine].launch({ headless: true }); await b.close(); return { ok: true }; } catch (e) { return { ok: false, reason: `not installed (npx playwright install ${t.engine}): ${(e as Error).message.split("\n")[0].slice(0, 100)}` }; } },
  open: async (t, o) => wrap(await ENGINES[t.engine].launch(launchOpts(o.proxy))),
};

// ---- installed: branded browsers on this machine (Playwright drives them through their channel) ----
const CHANNELS: { id: string; channel: string; label: string }[] = [
  { id: "chrome", channel: "chrome", label: "Google Chrome" }, { id: "msedge", channel: "msedge", label: "Microsoft Edge" },
  { id: "chrome-beta", channel: "chrome-beta", label: "Google Chrome Beta" }, { id: "msedge-beta", channel: "msedge-beta", label: "Microsoft Edge Beta" },
];
const channelOk = new Map<string, Promise<{ ok: boolean; reason?: string }>>();
const installed: BrowserProvider = {
  kind: "installed",
  targets: () => CHANNELS.map((c) => ({ id: c.id, label: `${c.label} on ${HOST_OS} (installed)`, engine: "chromium", os: HOST_OS, kind: "installed", real: true })),
  available: (t) => {
    if (!channelOk.has(t.id)) channelOk.set(t.id, (async () => {
      try { const b = await chromium.launch({ headless: true, channel: CHANNELS.find((c) => c.id === t.id)!.channel }); await b.close(); return { ok: true }; }
      catch (e) { return { ok: false, reason: /executable doesn't exist|not found|is not found/i.test((e as Error).message) ? `${t.label.replace(/ \(installed\)$/, "")} is not installed on this machine` : (e as Error).message.split("\n")[0].slice(0, 120) }; }
    })());
    return channelOk.get(t.id)!;
  },
  open: async (t, o) => wrap(await chromium.launch({ ...launchOpts(o.proxy), channel: CHANNELS.find((c) => c.id === t.id)!.channel })),
};

// ---- server: Playwright browser servers on machines you run (VMs) ----
interface ServerDef { ws: string; engine: Engine; os: string; label?: string; real?: boolean }
/** QA_BROWSER_SERVERS = {"mac": {"ws": "ws://mac-vm:3000/", "engine": "webkit", "os": "macos", "label": "WebKit on the macOS VM"}} */
export function serverDefs(): Record<string, ServerDef> {
  const raw = process.env.QA_BROWSER_SERVERS;
  if (!raw) return {};
  try {
    const defs = JSON.parse(raw) as Record<string, ServerDef>;
    for (const d of Object.values(defs)) registerSecrets("browser-targets", [new URL(d.ws).searchParams.get("token"), new URL(d.ws).password]); // tokens in the URL never reach logs
    return defs;
  } catch (e) { throw new Error(`QA_BROWSER_SERVERS is not valid JSON: ${(e as Error).message}`); }
}
const server: BrowserProvider = {
  kind: "server",
  targets: () => Object.entries(serverDefs()).map(([name, d]) => ({ id: `server:${name}`, label: d.label ?? `${d.engine} on ${d.os} (${name})`, engine: d.engine, os: d.os, kind: "server", real: d.real ?? false })),
  available: async (t) => {
    const d = serverDefs()[t.id.slice(7)];
    try { const b = await ENGINES[d.engine].connect(d.ws, { timeout: 10_000 }); await b.close(); return { ok: true }; }
    catch (e) { return { ok: false, reason: `cannot reach the browser server: ${(e as Error).message.split("\n")[0].slice(0, 120)}` }; }
  },
  // A remote browser does not use this machine's egress proxy: scope is enforced on its context instead (see guardScope).
  open: async (t) => { const d = serverDefs()[t.id.slice(7)]; return wrap(await ENGINES[d.engine].connect(d.ws, { timeout: 30_000 })); },
};

// ---- cloud: device providers ----
interface CloudDef { id: string; label: string; engine: Engine; os: string; device?: boolean; caps: Record<string, unknown> }
const PW = (() => { try { return (createRequire(import.meta.url)("playwright/package.json") as { version: string }).version; } catch { return "unknown"; } })();
const BROWSERSTACK: CloudDef[] = [
  { id: "safari-macos", label: "Safari engine (WebKit) on macOS Sonoma", engine: "webkit", os: "macos", caps: { browser: "playwright-webkit", os: "osx", os_version: "Sonoma" } },
  { id: "chrome-macos", label: "Chrome on macOS Sonoma", engine: "chromium", os: "macos", caps: { browser: "chrome", browser_version: "latest", os: "osx", os_version: "Sonoma" } },
  { id: "edge-windows", label: "Edge on Windows 11", engine: "chromium", os: "windows", caps: { browser: "edge", browser_version: "latest", os: "Windows", os_version: "11" } },
  { id: "chrome-windows", label: "Chrome on Windows 11", engine: "chromium", os: "windows", caps: { browser: "chrome", browser_version: "latest", os: "Windows", os_version: "11" } },
  { id: "firefox-windows", label: "Firefox on Windows 11", engine: "firefox", os: "windows", caps: { browser: "playwright-firefox", os: "Windows", os_version: "11" } },
  { id: "chrome-android", label: "Chrome on a real Samsung Galaxy S23", engine: "chromium", os: "android", device: true, caps: { deviceName: "Samsung Galaxy S23", osVersion: "13.0", browserName: "chrome", realMobile: "true" } },
];
const LAMBDATEST: CloudDef[] = [
  { id: "safari-macos", label: "Safari engine (WebKit) on macOS Sonoma", engine: "webkit", os: "macos", caps: { browserName: "pw-webkit", browserVersion: "latest", "LT:Options": { platform: "MacOS Sonoma" } } },
  { id: "edge-windows", label: "Edge on Windows 11", engine: "chromium", os: "windows", caps: { browserName: "MicrosoftEdge", browserVersion: "latest", "LT:Options": { platform: "Windows 11" } } },
  { id: "chrome-windows", label: "Chrome on Windows 11", engine: "chromium", os: "windows", caps: { browserName: "Chrome", browserVersion: "latest", "LT:Options": { platform: "Windows 11" } } },
  { id: "chrome-android", label: "Chrome on a real Pixel 8", engine: "chromium", os: "android", device: true, caps: { "LT:Options": { platformName: "android", deviceName: "Pixel 8", platformVersion: "14", isRealMobile: true } } },
];
interface Cloud { name: "browserstack" | "lambdatest"; defs: CloudDef[]; userVar: string; keyVar: string; endpoint: (caps: Record<string, unknown>, device: boolean) => string; caps: (d: CloudDef, user: string, key: string, run: string) => Record<string, unknown> }
const CLOUDS: Cloud[] = [
  { name: "browserstack", defs: BROWSERSTACK, userVar: "QA_BROWSERSTACK_USERNAME", keyVar: "QA_BROWSERSTACK_ACCESS_KEY",
    endpoint: (caps) => `wss://cdp.browserstack.com/playwright?caps=${encodeURIComponent(JSON.stringify(caps))}`,
    caps: (d, user, key, run) => ({ ...d.caps, "browserstack.username": user, "browserstack.accessKey": key, "client.playwrightVersion": PW, project: "QA Orchestrator", build: run, name: d.label, ...(process.env.QA_BROWSERSTACK_LOCAL === "1" ? { "browserstack.local": "true" } : {}) }) },
  { name: "lambdatest", defs: LAMBDATEST, userVar: "QA_LT_USERNAME", keyVar: "QA_LT_ACCESS_KEY",
    endpoint: (caps) => `wss://cdp.lambdatest.com/playwright?capabilities=${encodeURIComponent(JSON.stringify(caps))}`,
    caps: (d, user, key, run) => ({ ...d.caps, "LT:Options": { ...(d.caps["LT:Options"] as object), user, accessKey: key, build: run, name: d.label, playwrightClientVersion: PW, ...(process.env.QA_LT_TUNNEL === "1" ? { tunnel: true } : {}) } }) },
];
/** The connect URL for a cloud target (keys inside; registered with central redaction so it never appears in output). */
export function cloudEndpoint(id: string, run = "qa"): { url: string; device: boolean } {
  const [name, tid] = id.split(":"), c = CLOUDS.find((x) => x.name === name), d = c?.defs.find((x) => x.id === tid);
  if (!c || !d) throw new Error(`unknown cloud target ${id}`);
  const user = process.env[c.userVar], key = process.env[c.keyVar];
  if (!user || !key) throw new Error(`${c.userVar} and ${c.keyVar} are not set`);
  registerSecrets("browser-targets", [key]);
  return { url: c.endpoint(c.caps(d, user, key, run), !!d.device), device: !!d.device };
}
const cloud: BrowserProvider = {
  kind: "cloud",
  targets: () => CLOUDS.flatMap((c) => c.defs.map((d) => ({ id: `${c.name}:${d.id}`, label: `${d.label} (${c.name === "browserstack" ? "BrowserStack" : "LambdaTest"})`, engine: d.engine, os: d.os, kind: "cloud" as const, real: true, device: d.device }))),
  available: async (t) => { const c = CLOUDS.find((x) => t.id.startsWith(`${x.name}:`))!; return process.env[c.userVar] && process.env[c.keyVar] ? { ok: true } : { ok: false, reason: `no ${c.name === "browserstack" ? "BrowserStack" : "LambdaTest"} account configured (${c.userVar} / ${c.keyVar})` }; },
  open: async (t) => {
    const { url, device } = cloudEndpoint(t.id, process.env.QA_RUN_ID ?? "qa");
    if (device) { // a real phone: Playwright's Android driver over the provider's endpoint
      const dev = await _android.connect(url, { timeout: 120_000 });
      const ctx = await dev.launchBrowser();
      return { context: async () => ctx, version: `${dev.model()} ${(await ctx.browser()?.version()) ?? ""}`.trim(), close: async () => { await ctx.close().catch(() => {}); await dev.close().catch(() => {}); } };
    }
    return wrap(await chromium.connect(url, { timeout: 120_000 })); // every engine is reached through the chromium client (provider protocol)
  },
};

/** Targets that cannot be driven through Playwright: listed so a config asking for them gets the reason. */
const UNSUPPORTED: (BrowserTarget & { reason: string })[] = [
  { id: "safari-ios", label: "Safari on iPhone", engine: "webkit", os: "ios", kind: "cloud", real: true, device: true, reason: "Safari on iOS cannot be driven through Playwright; it needs Appium / WebDriver on a device provider (not built)" },
];

export const PROVIDERS: BrowserProvider[] = [bundled, installed, server, cloud];
export function allTargets(): BrowserTarget[] { return [...PROVIDERS.flatMap((p) => p.targets()), ...UNSUPPORTED]; }
export function findTarget(id: string): { target: BrowserTarget; provider?: BrowserProvider; unsupported?: string } {
  const u = UNSUPPORTED.find((x) => x.id === id);
  if (u) return { target: u, unsupported: u.reason };
  for (const p of PROVIDERS) { const t = p.targets().find((x) => x.id === id); if (t) return { target: t, provider: p }; }
  throw new Error(`unknown browser target "${id}". Known: ${allTargets().map((t) => t.id).join(", ")}`);
}
export async function availability(id: string): Promise<{ ok: boolean; reason?: string }> {
  const f = findTarget(id);
  return f.unsupported ? { ok: false, reason: f.unsupported } : f.provider!.available(f.target);
}
export async function openTarget(id: string, o: { proxy?: string } = {}): Promise<OpenedTarget & { target: BrowserTarget }> {
  const f = findTarget(id);
  if (f.unsupported) throw new Error(f.unsupported);
  return { ...(await f.provider!.open(f.target, f.target.kind === "bundled" || f.target.kind === "installed" ? o : {})), target: f.target };
}
/** Baseline folder for a target: its id and OS ("chromium-windows", "chrome-windows", "browserstack-safari-macos-macos"). */
export const baselineKey = (t: BrowserTarget) => `${t.id.replace(/[^a-z0-9-]+/gi, "-")}-${t.os}`;

/**
 * A browser on another machine does not go through this machine's egress proxy, so the scope is enforced on its
 * context: every request outside the run's scope is aborted (and counted).
 */
export async function guardScope(ctx: BrowserContext, scope: Scope): Promise<{ blocked: Set<string> }> {
  const blocked = new Set<string>();
  await ctx.route("**/*", (route) => { try { assertInScope(route.request().url(), scope); return route.continue(); } catch { try { blocked.add(new URL(route.request().url()).host); } catch {} return route.abort("blockedbyclient"); } });
  return { blocked };
}
