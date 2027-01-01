import path from "node:path";
import { runsDir } from "@qa/data/runs.ts";
import { snapshotVerdict } from "@qa/data/registry.ts";
import { pageOf, readCursor } from "@qa/data/page.ts";
import { SCAN_PROFILES } from "@qa/core/scan-profile.ts";
import { checksFor, DEFAULT_MODULES, MODULE_IDS, MODULES, moduleById, moduleReadiness, type ReadinessEnv } from "@qa/core/modules.ts";
import { gridSettings } from "@qa/data/grid-settings.ts";
import { accountFormsIn, accountSetup } from "@qa/core/account-forms.ts";
import { loadPlanFrom, LoadPlanError } from "@qa/core/load-plan.ts";
import { listVault } from "@qa/data/vault.ts";
import dns from "node:dns/promises";
import type { SessionState, Option, Question, Probe, CredentialAnswer, Intake, Plan } from "@qa/core/session.ts";
export type { SessionState, Option, Question, Probe, CredentialAnswer, Intake, Plan } from "@qa/core/session.ts";
import { db, audit } from "@qa/data/db.ts";
import { checkAttachments, startReply, supersedeReplies } from "./assist.ts";
import { agentModel } from "@qa/ai/client.ts";
import { atLeast, type AuthUser } from "./auth.ts";
import { isPrivateHost, productionReason } from "@qa/core/scope.ts";
import { putSecret, secretExists } from "@qa/data/vault.ts";
import { newId } from "@qa/core/security.ts";
import { enqueueRun } from "@qa/data/runs.ts";
import { activeRunOf, getRun, runsOf, transition } from "@qa/data/runstore.ts";
import { DEAD_STATES } from "@qa/core/runstate.ts";
import { assertAllowed, confirmDomain, isAllowed } from "@qa/data/allowlist.ts";

/**
 * Conversational intake (blueprint FR-01/FR-02): the user gives a URL, the server probes it once,
 * and asks 2-4 targeted questions plus an authorization confirmation. States:
 * idle -> clarifying -> ready -> queued -> running -> defect_detected | completed | failed.
 * The questions are built deterministically from the probe; no model output decides what is asked.
 */

const err = (status: number, m: string) => Object.assign(new Error(m), { status });
const allowPrivate = () => process.env.QA_ALLOW_PRIVATE === "1";

// ---------------- probe (SSRF-safe single fetch) ----------------
export function normalizeTarget(raw: string): URL {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`); } catch { throw err(400, "That does not look like a website address"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw err(400, "Only http and https sites can be tested");
  if (u.username || u.password) throw err(400, "Remove the user name or password from the address");
  if (isPrivateHost(u.hostname) && !allowPrivate()) throw err(400, "Private and local addresses are blocked on this server (set QA_ALLOW_PRIVATE=1 to allow them)");
  u.hash = "";
  return u;
}
async function assertPublicDns(host: string) {
  if (allowPrivate()) return;
  const addrs = await dns.lookup(host, { all: true }).catch(() => { throw err(400, `Cannot resolve ${host}`); });
  if (addrs.some((a) => isPrivateHost(a.address))) throw err(400, `${host} resolves to a private address; blocked`);
}
/** The page's own scripts (same site only, a few, size-limited): an app drawn by JavaScript has its login form there. */
async function ownScripts(html: string, page: URL): Promise<string[]> {
  const urls = [...html.matchAll(/<(?:script\b[^>]*\bsrc|link\b[^>]*\brel=["']?modulepreload["']?[^>]*\bhref)\s*=\s*["']?([^"'\s>]+)/gi)]
    .flatMap((m) => { try { return [new URL(m[1], page)]; } catch { return []; } }).filter((u) => u.origin === page.origin);
  return Promise.all([...new Map(urls.map((u) => [u.href, u])).values()].slice(0, 8).map(async (u) => {
    try {
      const r = await fetch(u, { redirect: "manual", headers: { "user-agent": "AgenticQA-Probe/1.0" }, signal: AbortSignal.timeout(8000) });
      const rd = r.ok ? r.body?.getReader() : undefined, dec = new TextDecoder(); let t = "";
      while (rd && t.length < 3_000_000) { const { done, value } = await rd.read(); if (done) break; t += dec.decode(value, { stream: true }); }
      await rd?.cancel().catch(() => {});
      return t;
    } catch { return ""; } // one script that does not answer: the browser looks again when the run starts
  }));
}
export async function probe(target: URL): Promise<Probe> {
  const t0 = Date.now();
  const base: Probe = { url: target.toString(), finalUrl: target.toString(), status: 0, ms: 0, title: "", spa: false, hasLogin: false, hasSignup: false, hasCart: false, hasCheckout: false, payments: [] };
  try {
    let url = target, res: Response | undefined;
    for (let hop = 0; hop < 5; hop++) {
      await assertPublicDns(url.hostname);
      res = await fetch(url, { redirect: "manual", headers: { "user-agent": "AgenticQA-Probe/1.0", accept: "text/html" }, signal: AbortSignal.timeout(15_000) });
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) { url = normalizeTarget(new URL(loc, url).toString()); continue; }
      break;
    }
    const reader = res!.body?.getReader(); let html = ""; const dec = new TextDecoder();
    while (reader && html.length < 1_500_000) { const { done, value } = await reader.read(); if (done) break; html += dec.decode(value, { stream: true }); }
    await reader?.cancel().catch(() => {});
    const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const all = html.toLowerCase(), spa = text.length < 400 && /<div id="(root|app|__next)"/i.test(html);
    const account = accountFormsIn(html, spa ? await ownScripts(html, url) : []);
    return {
      ...base, finalUrl: url.toString(), status: res!.status, ms: Date.now() - t0,
      title: (html.match(/<title[^>]*>([^<]{0,200})/i)?.[1] ?? "").trim(),
      spa, hasLogin: account.login, hasSignup: account.signup,
      hasCart: /\b(cart|basket|bag)\b/.test(all), hasCheckout: /\b(checkout|place order|buy now)\b/.test(all),
      payments: ["razorpay", "stripe", "paypal", "paytm"].filter((p) => all.includes(p)),
    };
  } catch (e) {
    if ((e as { status?: number }).status) throw e;
    return { ...base, ms: Date.now() - t0, error: (e as Error).message.slice(0, 200) };
  }
}

// ---------------- questions ----------------
/** The vault entry holding the workspace's read-only database connection (Settings → Database). */
export const DATA_SECRET = "data.connection";
export function buildQuestions(p: Probe, env?: ReadinessEnv): Question[] {
  const host = new URL(p.finalUrl).host;
  const auth = p.hasLogin || p.hasSignup, maybe = auth || p.spa, shop = p.hasCart || p.hasCheckout || p.spa;
  const flows: Option[] = [{ value: "public", label: "Public pages (load, links, console, network, layout)" }];
  flows.push({ value: "auth", label: `Sign-up and login forms${auth ? "" : " (not found on this site)"}` });
  flows.push({ value: "security", label: "Security check (OWASP ZAP baseline, passive, about 2 min, plus security headers and cookies)" });
  flows.push({ value: "journey", label: `Shopping journey (product, cart; stops before checkout)${shop ? "" : " (not detected on the first page)"}` });
  flows.push({ value: "explore", label: "Explore every control (AI QA engine): signs in, clicks each link, button and menu once, fills forms with test data, checks each result, and lists what is missing" });
  const q: Question[] = [
    { id: "authorized", kind: "confirm", prompt: `I own ${host} or have the owner's written permission to test it.`, required: true },
    { id: "flows", kind: "multi", prompt: "Which parts should I test?", options: flows, required: true, default: ["public", ...(auth ? ["auth"] : []), ...(shop ? ["journey"] : [])] },
  ];
  q.push({ id: "credentials", kind: "credential", prompt: "Login and logged-in pages need a test account. Pick one from the vault, add one (stored encrypted), or skip logged-in testing.", required: true });
  if (maybe) q.push({ id: "secondAccount", kind: "credential", prompt: "Optional: a second test account, to check that one account cannot see another's details. Skip if you have only one.", required: false });
  if (shop || maybe || flows.length) q.push({ id: "uploadApproval", kind: "confirm", prompt: "Optional: I approve test uploads to this site for 7 days. The run sends a small test file through the site's upload forms; the file stays on the site.", required: false });
  q.push({ id: "activeSecurity", kind: "confirm", prompt: "Optional: I authorise active security checks on this site for 7 days. The run sends harmless test values in the site's own link parameters (a marker to see if it is echoed unescaped, and one quote to see if a database error appears). Nothing is written and no data is read.", required: false });
  if (maybe) q.push({ id: "crossAccountWrites", kind: "confirm", prompt: "Optional: I approve the run changing account B's details as account A, for 7 days (a test value is written into one free-text field of B's page, then put back). Only with a second test account.", required: false });
  if (maybe) q.push({ id: "regularAccount", kind: "confirm", prompt: "Optional: the first test account is a regular user, not an administrator. If so, the run checks that it cannot open the site's administrator pages.", required: false });
  q.push({ id: "activeForms", kind: "confirm", prompt: "Optional: I also authorise the run to SUBMIT the site's forms with test values, for 7 days. Each form is submitted up to three times, so the test values are saved on the site if it stores them. Payment, account, upload, checkout and delete forms are never submitted.", required: false });
  if (maybe) q.push({ id: "emailInbox", kind: "text", prompt: "Optional: a test inbox the site sends mail to (a Mailpit API URL), to check sign-up, password reset and order e-mails. Point the site's SMTP at it first.", required: false, placeholder: "http://127.0.0.1:8025" });
  q.push({ id: "signup", kind: "choice", prompt: "How should I use the test account with sign-up?", required: false, default: "no",
    options: [{ value: "no", label: "Only log in" }, { value: "yes", label: "Log in; sign up first only if the site says the account does not exist" },
      { value: "first", label: "Create the account first (Create account / sign-up page), then log in" }] });
  if (shop) q.push({ id: "placeOrder", kind: "choice", prompt: "At checkout, may I place a test order? Real card or UPI payments are never made.", required: true, default: "no",
    options: [{ value: "no", label: "No, stop before placing the order" }, { value: "cod", label: "Yes, Cash on Delivery only" },
      { value: "test", label: "Yes: a payment gateway in test mode (only when the site's own code uses a test key; the gateway's test card or test bank, never a live key), else Cash on Delivery" }] });
  // Testing modules: the kinds of testing, and what this version can run of each (never shown as passed when not run).
  q.push({ id: "modules", kind: "multi", prompt: "Which kinds of testing should I run? The report covers these; the rest are listed as not selected.", required: false, default: DEFAULT_MODULES,
    options: MODULES.map((m) => ({ value: m.id, label: m.label, hint: m.covers, badge: m.support,
      note: m.support === "available" || m.support === "partial" ? `Runs: ${m.runs}` : `Needs ${m.needs}; reported as ${m.support === "requires_access" ? "REQUIRES ACCESS" : "NOT TESTED"}`,
      // Whether it will run under each scan profile, so the setup can warn before the run instead of reporting it after.
      readiness: env ? Object.fromEntries((["quick", "standard", "full"] as const).map((n) => [n, moduleReadiness(m.id, n, env)])) : undefined })) });
  q.push({ id: "scanProfile", kind: "choice", prompt: "How deep should the scan be? Runs are compared only with runs of the same depth.", required: false, default: "standard",
    options: (["quick", "standard", "full"] as const).map((n) => ({ value: n, label: `${SCAN_PROFILES[n].label}: ${SCAN_PROFILES[n].summary}` })) });
  // Shown by the setup only with their module: the site's API description (API & backend), the owner's load-test approval (Load & stress).
  q.push({ id: "apiSpec", kind: "text", prompt: "The site's API description (OpenAPI or Swagger), if it is not published at a usual address", required: false, placeholder: "https://api.example.com/openapi.json" });
  q.push({ id: "repository", kind: "text", prompt: "The site's code on GitHub: its dependencies and secrets are checked, and the API routes it defines are tested", required: false, placeholder: "https://github.com/owner/repo" });
  q.push({ id: "pullRequest", kind: "text", prompt: "A pull request to check (GitHub link): its changed files are matched to the pages and API endpoints they affect", required: false, placeholder: "https://github.com/owner/repo/pull/123" });
  q.push({ id: "apiHosts", kind: "text", prompt: "The site's backend API addresses, if they are on another domain", required: false, placeholder: "api.example.com, backend.example.app" });
  q.push({ id: "load", kind: "text", prompt: "Load test approval", required: false });
  q.push({ id: "fullRetest", kind: "confirm", prompt: "Optional: full retest for release sign-off. Re-inspect every page (no reuse of unchanged pages) and extend Lighthouse and the cross-browser grid to cover as many pages as time allows. Slower, but nothing is skipped.", required: false });
  q.push({ id: "requirements", kind: "text", prompt: "Requirements or acceptance criteria, one per line (optional). The run shows which requirement each test covers and which have no test.", required: false, placeholder: "REQ-1: Users can reset their password by e-mail\nThe checkout total includes shipping\nOrders appear in the order history" });
  q.push({ id: "expected", kind: "text", prompt: "Anything specific to check, or what counts as success? (optional)", required: false, placeholder: "e.g. the cart total must include shipping once" });
  return q;
}

// ---------------- persistence ----------------
async function addMessage(sid: string, role: "ai" | "user" | "system", body: Record<string, unknown>) {
  await db().query("INSERT INTO app_messages(session_id, role, body) VALUES ($1,$2,$3)", [sid, role, JSON.stringify(body)]);
}
async function load(u: AuthUser, sid: string) {
  const r = (await db().query("SELECT * FROM app_test_sessions WHERE id=$1 AND workspace_id=$2", [sid, u.workspaceId])).rows[0];
  if (!r) throw err(404, "session not found");
  return r as { id: string; state: SessionState; target_url: string; intake: Intake };
}
async function save(sid: string, state: SessionState, intake: Intake) {
  await db().query("UPDATE app_test_sessions SET state=$2, intake=$3, updated_at=now() WHERE id=$1", [sid, state, JSON.stringify(intake)]);
}
/** The decision from the run's own snapshot, as its report page works it out, so the list and the report always agree; the stored one when the files are not here. */
const withVerdict = <T extends { id: string; state: string; verdict: string | null }>(rows: T[]): T[] =>
  rows.map((r) => !/^(completed|defect_detected)$/.test(r.state) ? r : { ...r, verdict: snapshotVerdict(path.join(runsDir(), r.id)) ?? r.verdict });
export async function listSessions(ws: string) {
  return withVerdict((await db().query(
    `SELECT s.id, s.target_url, s.state, s.created_at, s.updated_at, u.email AS created_by, s.run->'registry'->'release'->>'verdict' AS verdict
       FROM app_test_sessions s LEFT JOIN app_users u ON u.id=s.created_by WHERE s.workspace_id=$1 ORDER BY s.created_at DESC LIMIT 200`, [ws])).rows);
}
/** One page of the workspace's sessions, newest first. `next` is the cursor of the following page (null: that was all). */
export async function pageSessions(ws: string, limit: number, cursor?: string) {
  const at = cursor ? readCursor(cursor) : undefined;
  const rows = (await db().query(
    `SELECT s.id, s.target_url, s.state, s.created_at, s.updated_at, u.email AS created_by, s.run->'registry'->'release'->>'verdict' AS verdict, s.created_at::text AS cur
       FROM app_test_sessions s LEFT JOIN app_users u ON u.id=s.created_by
      WHERE s.workspace_id=$1 AND ($2::timestamptz IS NULL OR (s.created_at, s.id) < ($2::timestamptz, $3))
      ORDER BY s.created_at DESC, s.id DESC LIMIT $4`, [ws, at?.at ?? null, at?.id ?? "", limit + 1])).rows;
  return pageOf(withVerdict(rows), limit);
}
export async function getSession(u: AuthUser, sid: string) {
  const s = await load(u, sid);
  const messages = (await db().query("SELECT id, role, body, created_at FROM app_messages WHERE session_id=$1 ORDER BY id", [sid])).rows;
  const latest = (await runsOf(sid))[0];
  const latestRun = latest ? { id: latest.id, state: latest.state, outcome: latest.outcome, attempt: latest.attempt, maxAttempts: latest.max_attempts, error: latest.error, errorKind: latest.error_kind, retryOf: latest.retry_of, createdAt: latest.created_at, finishedAt: latest.finished_at } : null;
  return { id: s.id, target_url: s.target_url, state: s.state, intake: s.intake, run: (s as { run?: unknown }).run ?? null, latestRun, messages };
}

function probeSummary(p: Probe): string {
  if (p.error) return `I could not load ${p.url} (${p.error}). I can still prepare a plan, but checks will fail until the site responds.`;
  const found = [p.hasLogin && "a login form", p.hasSignup && "sign-up", p.hasCart && "a cart", p.hasCheckout && "checkout", p.payments.length && `payment scripts (${p.payments.join(", ")})`].filter(Boolean);
  const head = `I loaded ${p.finalUrl} (HTTP ${p.status}, ${p.ms} ms${p.title ? `, "${p.title}"` : ""}).`;
  const account = accountSetup([], { login: p.hasLogin, signup: p.hasSignup }, false).note;
  if (p.spa) return `${head} It is a client-rendered app, so most content appears only after JavaScript runs; I will confirm the flows in the browser. ${account}`;
  return `${head} ${found.length ? `I found ${found.join(", ")}.` : "I found no login or shop features in the first page."} ${account}`;
}

export async function createSession(u: AuthUser, rawUrl: string) {
  const target = normalizeTarget(rawUrl);
  const prod = productionReason(target.hostname); if (prod) throw err(403, prod);
  const p = await probe(target);
  const g = await gridSettings(u.workspaceId).catch(() => undefined);
  const env: ReadinessEnv = { gridEnabled: !!g && g.enabled && g.browsers.length > 0 && g.viewports.length > 0,
    // Load: the setup collects the owner's approval. Database: a connection in Settings (vault) or the server's environment.
    loadApproved: true, dataConnected: !!process.env.QA_DATA_DATABASE_URL || (await listVault(u.workspaceId).catch(() => [])).some((v) => v.name === DATA_SECRET),
    telemetryConnected: !!process.env.QA_PROMETHEUS_URL };
  const intake: Intake = { probe: p, questions: buildQuestions(p, env), answers: {} };
  const sid = newId("ts");
  await db().query("INSERT INTO app_test_sessions(id, workspace_id, created_by, target_url, state, intake) VALUES ($1,$2,$3,$4,'clarifying',$5)", [sid, u.workspaceId, u.id, p.finalUrl, JSON.stringify(intake)]);
  await addMessage(sid, "user", { text: `Test ${target.toString()}` });
  await addMessage(sid, "ai", { text: `${probeSummary(p)} A few questions before I start:`, questions: intake.questions.map((q) => q.id) });
  await audit(u.workspaceId, u.id, "session.create", { sid, url: p.finalUrl });
  return getSession(u, sid);
}

/** Validates answers; new credentials go straight into the vault and only their ids are kept. */
export async function answer(u: AuthUser, sid: string, raw: Record<string, unknown>) {
  const s = await load(u, sid);
  if (s.state !== "clarifying" && s.state !== "ready") throw err(409, `answers are closed (session is ${s.state})`);
  const intake = s.intake, shown: string[] = [];
  for (const [id, v] of Object.entries(raw ?? {})) {
    const q = intake.questions.find((x) => x.id === id);
    if (!q) throw err(400, `unknown question: ${id}`);
    if (q.kind === "confirm") {
      if (v !== true) throw err(400, "Testing needs the authorization confirmation");
      // The site joins the workspace's allowed list when an owner or admin confirms; members can only test listed sites.
      const listed = await isAllowed(u.workspaceId, s.target_url);
      if (!listed && !atLeast(u.role, "admin")) throw err(403, `${new URL(s.target_url).hostname} is not on this workspace's list of allowed sites. Ask an owner or admin to confirm it (Settings → Allowed sites), then answer again.`);
      const added = !listed && await confirmDomain(u, s.target_url, "intake", `confirmed in the intake chat of ${sid}`);
      intake.answers[id] = true; shown.push(added ? "Authorization confirmed (site added to the allowed list)" : "Authorization confirmed");
    }
    else if (q.kind === "choice") { if (!q.options.some((o) => o.value === v)) throw err(400, `${id}: invalid choice`); intake.answers[id] = v; shown.push(q.options.find((o) => o.value === v)!.label); }
    else if (q.kind === "multi") {
      const arr = Array.isArray(v) ? v.map(String) : [];
      if (!arr.length || arr.some((x) => !q.options.some((o) => o.value === x))) throw err(400, `${id}: pick at least one listed option`);
      intake.answers[id] = [...new Set(arr)]; shown.push(`Scope: ${arr.join(", ")}`);
    } else if (q.kind === "text" && id === "load") {
      const t = String(v ?? "").trim();
      if (!t) { delete intake.answers[id]; continue; }
      // Checked now, so a mistake is reported at once; the plan builds the approval record from it.
      try { const { approval, profile } = loadPlanFrom(t.slice(0, 4000), s.target_url, u.email); intake.answers[id] = t.slice(0, 4000);
        shown.push(`Load test (${profile.mode}) approved by ${approval.approvedBy}: up to ${profile.vus} users, ${profile.rps} requests/s, ${profile.durationSeconds} s, stops at ${approval.stopErrorRatePct} % errors`); }
      catch (e) { if (e instanceof LoadPlanError) throw err(400, `Load test approval: ${e.message}`); throw e; }
    } else if (q.kind === "text" && id === "apiHosts") {
      const hosts = [...new Set(String(v ?? "").split(/[\s,]+/).map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0]).filter(Boolean))];
      if (!hosts.length) { delete intake.answers[id]; continue; }
      if (hosts.length > 10) throw err(400, "Backend addresses: at most 10");
      for (const h of hosts) if (!/^[a-z0-9.-]+(:\d+)?$/.test(h) || !h.includes(".")) throw err(400, `Backend address "${h}" is not a host name (like api.example.com)`);
      intake.answers[id] = hosts.join(", "); shown.push(`Backend: ${hosts.join(", ")}`);
    } else if (q.kind === "text" && id === "repository") {
      const t = String(v ?? "").trim().replace(/\/+$/, "");
      if (!t) { delete intake.answers[id]; continue; }
      if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(?:\.git)?(?:\/tree\/[^?#\s]+)?$/i.test(t)) throw err(400, "Code repository: a GitHub repository link, like https://github.com/owner/repo");
      intake.answers[id] = t.slice(0, 500); shown.push(`Code: ${t.slice(0, 120)}`);
    } else if (q.kind === "text" && id === "pullRequest") {
      const t = String(v ?? "").trim();
      if (!t) { delete intake.answers[id]; continue; }
      if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:[/?#].*)?$/i.test(t)) throw err(400, "Pull request: a GitHub pull request link, like https://github.com/owner/repo/pull/123");
      intake.answers[id] = t.slice(0, 500); shown.push(`Pull request: ${t.slice(0, 120)}`);
    } else if (q.kind === "text" && id === "emailInbox") {
      const t = String(v ?? "").trim().replace(/\/+$/, "");
      if (!t) { delete intake.answers[id]; continue; }
      try { const x = new URL(t); if (!/^https?:$/.test(x.protocol)) throw new Error("scheme"); } catch { throw err(400, "Test inbox: a Mailpit API URL, like http://127.0.0.1:8025"); }
      intake.answers[id] = t.slice(0, 300); shown.push(`Test inbox: ${t.slice(0, 80)}`);
    } else if (q.kind === "text" && id === "apiSpec") {
      const t = String(v ?? "").trim();
      if (!t) { delete intake.answers[id]; continue; }
      if (/^https?:\/\//i.test(t)) { try { new URL(t); } catch { throw err(400, "API description: not a valid URL"); } intake.answers[id] = t.slice(0, 2000); shown.push(`API description: ${t.slice(0, 120)}`); }
      else if (/^\s*[{]|^\s*(openapi|swagger)\s*:/i.test(t)) { if (t.length > 500_000) throw err(400, "API description: at most 500 KB"); intake.answers[id] = t; shown.push("API description: pasted"); }
      else throw err(400, "API description: a URL (https://…) or the OpenAPI / Swagger document itself (JSON or YAML)");
    } else if (q.kind === "text" && id === "requirements") {
      const t = String(v ?? "").trim().slice(0, 20_000);
      if (!t) { delete intake.answers[id]; continue; }
      const n = t.split(/\r?\n/).filter((x) => x.trim().length >= 3).length;
      intake.answers[id] = t; shown.push(`Requirements: ${n} line(s)`);
    } else if (q.kind === "text") { const t = String(v ?? "").trim().slice(0, 1000); intake.answers[id] = t; if (t) shown.push(`Expected: ${t}`); }
    else if (q.kind === "credential") {
      const c = (v ?? {}) as Record<string, string>;
      if (c.mode === "skip") { intake.answers[id] = { mode: "skip" }; shown.push("No test account (public checks only)"); }
      else if (c.mode === "vault") {
        const a = await secretExists(u.workspaceId, c.usernameId), b = await secretExists(u.workspaceId, c.passwordId);
        if (!a || !b) throw err(400, "pick a user name and a password from this workspace's vault");
        intake.answers[id] = { mode: "vault", usernameId: a.id, passwordId: b.id }; shown.push(`Test account ${a.hint} (from vault)`);
      } else if (c.mode === "new") {
        // The second account gets its own label, so its vault entries never overwrite the first account's.
        const base = String(c.label ?? "").trim() || new URL(s.target_url).hostname.replace(/[^A-Za-z0-9]+/g, "-");
        const label = id === "secondAccount" ? (String(c.label ?? "").trim() || `${base}-second`) : base;
        if (id === "secondAccount" && label === (intake.answers.credentialLabel as string | undefined)) throw err(400, "the second account needs its own label");
        if (id === "credentials") intake.answers.credentialLabel = label;
        if (!c.username || !c.password) throw err(400, "user name and password are both required");
        const a = await putSecret(u, `${label}.username`, "username", String(c.username));
        const b = await putSecret(u, `${label}.password`, "password", String(c.password));
        if (String(c.name ?? "").trim()) await putSecret(u, `${label}.name`, "other", String(c.name).trim()); // used to fill the name field when signing up
        intake.answers[id] = { mode: "vault", usernameId: a.id, passwordId: b.id }; shown.push(`Test account ${a.hint} (saved to vault as ${label})`);
      } else throw err(400, "credentials: mode must be skip, vault or new");
    }
  }
  await addMessage(sid, "user", { text: shown.join(" · ") || "(no answers)" });
  const missing = intake.questions.filter((q) => q.required && intake.answers[q.id] === undefined);
  if (missing.length) {
    await save(sid, "clarifying", intake);
    await addMessage(sid, "ai", { text: `Still needed: ${missing.map((q) => q.prompt).join(" / ")}`, questions: missing.map((q) => q.id) });
  } else {
    intake.plan = await planFrom(u, s.target_url, intake);
    await save(sid, "ready", intake);
    await addMessage(sid, "ai", { text: describePlan(intake.plan), ready: true });
  }
  return getSession(u, sid);
}
async function planFrom(u: AuthUser, target: string, i: Intake): Promise<Plan> {
  const c = i.answers.credentials as CredentialAnswer | undefined;
  // Modules not answered (an API client that predates them): the plan keeps the old behaviour, decided by the parts alone.
  const modules = Array.isArray(i.answers.modules) ? (i.answers.modules as string[]).filter((m) => MODULE_IDS.includes(m as never)) : undefined;
  const chk = modules ? checksFor(new Set(modules as never[])) : { walkThrough: false, security: false, functional: true };
  // The modules decide which parts must run: page-level modules need the walk-through, security its passive scan.
  const flows = [...new Set([...((i.answers.flows as string[]) ?? ["public"]), ...(chk.walkThrough ? ["explore"] : []), ...(chk.security ? ["security"] : [])])].filter((f) => chk.functional || (f !== "journey" && f !== "auth"));
  let credentials: Plan["credentials"];
  if (c?.mode === "vault") { const a = await secretExists(u.workspaceId, c.usernameId); credentials = { usernameId: c.usernameId, passwordId: c.passwordId, label: a?.hint ?? "vault" }; }
  // The second account only counts with a first one, and never the same account twice.
  const s2 = i.answers.secondAccount as CredentialAnswer | undefined;
  let secondAccount: Plan["secondAccount"];
  if (credentials && s2?.mode === "vault" && c?.mode === "vault" && s2.usernameId !== c.usernameId) { const b = await secretExists(u.workspaceId, s2.usernameId); secondAccount = { usernameId: s2.usernameId, passwordId: s2.passwordId, label: b?.hint ?? "vault" }; }
  return {
    flows: credentials ? flows : flows.filter((f) => f !== "journey" || !i.questions.some((q) => q.id === "credentials")),
    credentials, secondAccount,
    // Active security: a written authorization for this origin, with an expiry (safety-policy.ts validateSecurityScope).
    securityScope: i.answers.activeSecurity === true ? { origin: new URL(target).origin, allowedHosts: [], mode: "active", authorizationId: globalThis.crypto.randomUUID(), expiresAt: new Date(Date.now() + 7 * 864e5).toISOString() } : undefined,
    firstAccountRegular: credentials && i.answers.regularAccount === true ? true : undefined,
    crossAccountWrites: credentials && secondAccount && i.answers.crossAccountWrites === true ? { origin: new URL(target).origin, authorizationId: globalThis.crypto.randomUUID(), expiresAt: new Date(Date.now() + 7 * 864e5).toISOString() } : undefined,
    activeForms: i.answers.activeForms === true && i.answers.activeSecurity === true ? { origin: new URL(target).origin, authorizationId: globalThis.crypto.randomUUID(), expiresAt: new Date(Date.now() + 7 * 864e5).toISOString() } : undefined,
    // Test inbox: the address is generated per plan (Mailpit catches any address); only the API URL comes from the owner.
    emailInbox: i.answers.emailInbox ? { apiUrl: String(i.answers.emailInbox), toAddress: `qa-${new URL(target).hostname.replace(/[^a-z0-9]+/gi, "-")}-${Date.now().toString(36)}@${process.env.QA_TEST_EMAIL_DOMAIN || "qa-test.local"}` } : undefined,
    uploadApproval: i.answers.uploadApproval === true ? { origin: new URL(target).origin, approvedBy: u.email, expiresAt: new Date(Date.now() + 7 * 864e5).toISOString() } : undefined,
    requirements: (i.answers.requirements as string) || undefined,
    fullRetest: i.answers.fullRetest === true ? true : undefined,
    expected: (i.answers.expected as string) || undefined, allowPlaceOrder: i.answers.placeOrder === "cod" || i.answers.placeOrder === "test", testPayments: i.answers.placeOrder === "test", allowSignup: !!credentials && (i.answers.signup === "yes" || i.answers.signup === "first"), signupFirst: !!credentials && i.answers.signup === "first",
    authorizedBy: `${u.email} confirmed authorization in the intake chat`, host: new URL(target).host,
    scanProfile: ["quick", "standard", "full"].includes(String(i.answers.scanProfile)) ? String(i.answers.scanProfile) : "standard",
    modules,
    apiSpec: (!modules || modules.includes("api")) && i.answers.apiSpec ? String(i.answers.apiSpec) : undefined,
    repository: (!modules || modules.includes("api") || modules.includes("security")) && i.answers.repository ? { url: String(i.answers.repository) } : undefined,
    pullRequest: (!modules || modules.includes("api")) && i.answers.pullRequest ? { url: String(i.answers.pullRequest) } : undefined,
    apiHosts: i.answers.apiHosts ? String(i.answers.apiHosts).split(/,\s*/).filter(Boolean) : undefined,
    // The load test runs only with its module selected and the owner's approval given in the setup (24 h, this site only).
    ...((modules ?? []).includes("load") && i.answers.load ? (({ approval, profile }) => ({ loadApproval: approval, loadProfile: profile }))(loadPlanFrom(String(i.answers.load), target, u.email)) : {}),
  };
}
export function describePlan(p: Plan): string {
  const names: Record<string, string> = { public: "public pages", auth: "sign-up and login", journey: "shopping journey", security: "security check (OWASP ZAP baseline)", explore: "explore every control (AI QA engine)" };
  const mods = (p.modules ?? []).map((m) => moduleById(m)).filter((m): m is NonNullable<typeof m> => !!m);
  const notRun = mods.filter((m) => m.support === "not_available" || m.support === "requires_access");
  return [`Plan for ${p.host}: ${p.flows.map((f) => names[f] ?? f).join(", ")}.`,
    mods.length ? `Testing modules: ${mods.map((m) => m.label).join(", ")}.${notRun.length ? ` ${notRun.map((m) => m.label).join(", ")} cannot be run from a public URL in this version and will be reported as ${notRun.length === 1 ? "not tested" : "not tested or requires access"}.` : ""}${p.modules && !p.modules.includes("functional") ? " Without functional testing, pages are checked as a visitor: no account, no journey, no orders." : ""}` : "",
    p.credentials ? `Logged-in steps use the test account ${p.credentials.label}.` : p.flows.includes("explore") && (!p.modules || p.modules.includes("functional")) ? (p.flows.includes("auth") ? "No test account: the explore engine signs up with a new test account it creates, then logs in with it." : "No login or sign-up page is in the plan: the site is tested signed out, unless the browser finds one when the run starts.") : "No test account: logged-in steps are skipped.",
    p.secondAccount ? `A second test account (${p.secondAccount.label}) is used to check that the first account cannot see its details.` : "",
    p.credentials ? (p.signupFirst ?"I will create the account first (Create account), then log in with it and open the home page." : p.allowSignup ? "If the site says the account does not exist, I will sign up with it first, then log in and open the home page." : "I will only log in (no sign-up).") : "",
    p.testPayments ? "A test order may be placed: a payment gateway in test mode if the site's code proves it, else Cash on Delivery." : p.allowPlaceOrder ? "Cash on Delivery orders may be placed." : "I will stop before placing any order.",
    p.fullRetest ? "Full retest: every page is re-inspected (no reuse), and Lighthouse and the cross-browser grid cover as many pages as time allows." : "",
    p.requirements ? `Requirements traceability: ${p.requirements.split(/\r?\n/).filter((x) => x.trim().length >= 3).length} requirement(s) will be matched to the tests that cover them.` : "",
    p.expected ? `Also checking: ${p.expected.replace(/[.!?]?$/, ".")}` : "",
    "Press Start to queue the run."].filter(Boolean).join(" ");
}

/** Free text in the chat. Only QA-related input is accepted; everything else gets a fixed reply. */
/**
 * Values typed for a form, matched to its fields: "Label: value" pairs, or values in field order separated by new
 * lines, semicolons or commas (in that order of preference). "skip" (or nothing) means no values.
 */
export function parseInputAnswer(text: string, fields: { key: string; label: string }[]): Record<string, string> | null {
  const t = String(text ?? "").trim();
  if (!t || /^(skip|no|none|you choose|choose yourself)\.?$/i.test(t)) return null;
  const parts = (/\n/.test(t) ? t.split(/\r?\n/) : /;/.test(t) ? t.split(";") : t.split(",")).map((x) => x.trim()).filter((x, i, a) => x || i < a.length - 1);
  const out: Record<string, string> = {}, norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const byLabel = parts.map((p) => /^([^:=]{1,40})[:=]\s*(.*)$/.exec(p)).map((m) => m && fields.find((f) => norm(f.label) === norm(m[1]) || norm(f.label).startsWith(norm(m[1])) && norm(m[1]).length >= 3) ? { f: fields.find((f) => norm(f.label) === norm(m[1]) || norm(f.label).startsWith(norm(m[1])))!, v: m[2].trim() } : null);
  if (byLabel.length && byLabel.every(Boolean)) { for (const x of byLabel) out[x!.f.key] = x!.v.slice(0, 200); return out; }
  // "first name Areen, last name Sharma": each part starts with a field's label (the longest that fits), the rest is the value.
  const words = (x: string) => x.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  const byPrefix = parts.map((p) => {
    const pw = words(p);
    const f = [...fields].sort((a, b) => words(b.label).length - words(a.label).length).find((x) => { const lw = words(x.label).slice(0, 3); return lw.length > 0 && lw.every((w, i) => pw[i] === w) && pw.length > lw.length; });
    if (!f) return null;
    const n = words(f.label).slice(0, 3).length;
    const rest = p.trim().split(/\s+/).slice(n).join(" ").replace(/^(is|as|=|:|-)\s+/i, "").trim();
    return rest ? { f, v: rest } : null;
  });
  if (byPrefix.length && byPrefix.every(Boolean)) { for (const x of byPrefix) out[x!.f.key] = x!.v.slice(0, 200); return out; }
  fields.forEach((f, i) => { if (parts[i] !== undefined && parts[i] !== "") out[f.key] = parts[i].slice(0, 200); });
  return out;
}

/** "rerun", "run it again", "start the test", "test again"…: the tester wants a (new) run. */
export function rerunIntent(text: string): boolean {
  let s = String(text ?? "").trim().toLowerCase();
  for (let i = 0; i < 4; i++) s = s.replace(/^(please|pls|ok|okay|so|now|then|can you|could you|go ahead and|just)[\s,]+/, "");
  return /^(re-?run|re-?start|run (it |this |the [a-z ]{0,40})?again|test (it |this |the site )?again|start (it|again|a new run|the (test|tests|run|workflow|flow)( again)?)\b|start\.?$|go\.?$)/.test(s);
}
/** The tester asks for the order to be placed (Cash on Delivery is the only kind ever placed). */
export const wantsOrder = (text: string) => /\b(place|placing)\s+(the\s+|an\s+|my\s+)?order\b|order\s+placement|cash\s+on\s+delivery|\bcod\b/i.test(text);

/**
 * A new run of a finished session from the chat: same target and plan, plus the tester's instructions that were
 * not carried out. Asking for the order to be placed ("rerun and place the order") allows one Cash on Delivery test
 * order. The new session is queued at once; the reply in the old session links to it.
 */
async function rerunSession(u: AuthUser, s: { id: string; target_url: string; intake: Intake; run?: { unfollowed?: string[] } | null }, t: string) {
  const plan = s.intake.plan;
  if (!plan) { await addMessage(s.id, "ai", { text: "There is no plan to run yet: answer the questions above first." }); return getSession(u, s.id); }
  await assertAllowed(u.workspaceId, s.target_url);
  const todo = (s.run?.unfollowed ?? []).filter((x) => !rerunIntent(x));
  const cod = plan.allowPlaceOrder || wantsOrder(t) || todo.some(wantsOrder);
  const steps = [(plan.expected ?? "").replace(cod ? /\s*stop before placing (the|any) order\.?/gi : /$^/, "").trim().replace(/[.\s]+$/, ""), ...todo.filter((x) => !wantsOrder(x) || !/^(so\s+)?re-?run/i.test(x))].filter(Boolean);
  if (cod && !steps.some((x) => /place\s*(the\s*)?order/i.test(x))) steps.push("choose Cash on Delivery and click Place Order");
  const expected = steps.length ? `${steps.join(", then ")}.` : undefined;
  // The site may have changed since, or an older setup may have missed its login page: look again, and set the test up to fit.
  const seen = await probe(normalizeTarget(s.target_url)).catch(() => s.intake.probe), now = seen.error ? s.intake.probe : seen;
  const functional = !plan.modules || plan.modules.includes("functional");
  const setup = accountSetup(plan.flows, { login: now.hasLogin, signup: now.hasSignup }, !!plan.credentials);
  const newPlan: Plan = { ...plan, allowPlaceOrder: cod, expected, ...(functional ? { flows: setup.flows, allowSignup: plan.allowSignup || setup.signup === "yes" } : {}) };
  const intake: Intake = { probe: now, questions: s.intake.questions, answers: { ...s.intake.answers, ...(cod ? { placeOrder: "cod" } : {}), ...(expected ? { expected } : {}) }, plan: newPlan, queuedAt: new Date().toISOString() };
  const nid = newId("ts");
  await db().query("INSERT INTO app_test_sessions(id, workspace_id, created_by, target_url, state, intake) VALUES ($1,$2,$3,$4,'queued',$5)", [nid, u.workspaceId, u.id, s.target_url, JSON.stringify(intake)]);
  await addMessage(nid, "system", { text: `New run of ${s.id}, started from the chat ("${t.slice(0, 80)}").` });
  await addMessage(nid, "ai", { text: describePlan(newPlan).replace("Press Start to queue the run.", "Starting now.") });
  await addMessage(nid, "system", { text: "Run queued." });
  await audit(u.workspaceId, u.id, "session.rerun", { from: s.id, sid: nid, cod });
  await enqueueRun(nid, { createdBy: u.id });
  await addMessage(s.id, "ai", { newSession: nid, text: `Started a new run with the same plan${todo.length ? `, including ${todo.length === 1 ? "the instruction" : `the ${todo.length} instructions`} that ${todo.length === 1 ? "was" : "were"} not carried out` : ""}.${cod ? " It may place one Cash on Delivery test order (never card or UPI)." : ""} Opening it now.` });
  return getSession(u, s.id);
}

export async function say(u: AuthUser, sid: string, text: string, rawAttachments?: unknown, rawInputs?: unknown) {
  const receivedAt = Date.now();
  const s = await load(u, sid);
  const t = String(text ?? "").trim().slice(0, 1000);
  const attachments = checkAttachments(sid, rawAttachments);
  const inputs = rawInputs && typeof rawInputs === "object" && !Array.isArray(rawInputs) ? rawInputs as Record<string, unknown> : undefined;
  if (!t && !attachments.length && !inputs) throw err(400, "empty message");
  // The chat drives the orchestrator: "start" before a run, "rerun" after one.
  if (t && !attachments.length && !inputs && rerunIntent(t)) {
    if (s.state === "ready") { await addMessage(sid, "user", { text: t }); return start(u, sid); }
    if (["completed", "defect_detected", "failed"].includes(s.state)) { await addMessage(sid, "user", { text: t }); return rerunSession(u, s as Parameters<typeof rerunSession>[1], t); }
    if (s.state === "queued" || s.state === "running") { await addMessage(sid, "user", { text: t }); await addMessage(sid, "ai", { text: "This run is still going. Type “rerun” when it ends to start a new one, or tell me what to do now." }); return getSession(u, sid); }
  }
  if (s.state === "queued" || s.state === "running") {
    // The AI asked for form values and is waiting: this message is the answer (values are not echoed back).
    const open = (await db().query("SELECT id, body FROM app_messages WHERE session_id=$1 AND role='ai' AND body ? 'inputRequest' AND NOT COALESCE((body->>'answered')::boolean, false) ORDER BY id DESC LIMIT 1", [sid])).rows[0] as { id: number; body: { inputRequest: { id: string; fields: { key: string; label: string }[] } } } | undefined;
    if (open) {
      const fields = open.body.inputRequest.fields;
      const values = inputs ? Object.fromEntries(fields.filter((f) => String(inputs[f.key] ?? "").trim()).map((f) => [f.key, String(inputs[f.key]).trim().slice(0, 200)])) : parseInputAnswer(t, fields);
      const got = values ? fields.filter((f) => values[f.key]) : [];
      await db().query("UPDATE app_test_sessions SET intake = jsonb_set(intake, '{inputAnswers}', COALESCE(intake->'inputAnswers', '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb)), updated_at=now() WHERE id=$1", [sid, open.body.inputRequest.id, JSON.stringify(got.length ? values : null)]);
      await db().query("UPDATE app_messages SET body = body || '{\"answered\": true}'::jsonb WHERE id=$1", [open.id]);
      await addMessage(sid, "user", { text: got.length ? `Values for: ${got.map((f) => f.label).join(", ")} (hidden)` : "Skip: choose the values yourself", inputAnswer: true });
      const missing = fields.length - got.length;
      await addMessage(sid, "ai", { text: got.length ? `Got it. Typing ${got.length} value${got.length === 1 ? "" : "s"} into the form now${missing > 0 ? ` (${missing} field${missing === 1 ? "" : "s"} left empty)` : ""}.` : "Okay, I'll carry on without your values." });
      await audit(u.workspaceId, u.id, "session.inputs", { sid, fields: got.length });
      return getSession(u, sid);
    }
  }
  // Free text in the chat answers the open "anything specific to check" question only: the API description and the
  // load-test approval are structured answers given in the setup form, never guessed from a chat message.
  // Only "expected" takes free chat text; the structured text questions (URLs, approvals) are answered through the form.
  const structuredText = new Set(["apiSpec", "repository", "pullRequest", "apiHosts", "load", "emailInbox", "requirements"]);
  const pendingText = s.intake.questions.find((q) => q.kind === "text" && !structuredText.has(q.id) && s.intake.answers[q.id] === undefined);
  if (s.state === "clarifying" && pendingText && t && !attachments.length) return answer(u, sid, { [pendingText.id]: t });
  if (s.state === "queued" || s.state === "running") {
    // A hint for the AI agent: the runner reads intake.hints before every AI step (it may run in another process).
    const hint = attachments.length ? { text: t || "See the attached screenshot.", attachments: attachments.map((a) => a.id) } : t;
    await db().query("UPDATE app_test_sessions SET intake = jsonb_set(intake, '{hints}', COALESCE(intake->'hints', '[]'::jsonb) || jsonb_build_array($2::jsonb)), updated_at=now() WHERE id=$1", [sid, JSON.stringify(hint)]);
    await addMessage(sid, "user", { text: t, hint: true, ...(attachments.length ? { attachments } : {}) });
    await addMessage(sid, "ai", { text: s.state === "queued" ? "Noted. The AI follows this once the run reaches its AI steps." : "Got it. The AI stops what it is doing and follows this next. If a fixed step is running (page checks, sign-up, login), it finishes that first. Its own planned checks are skipped while you direct it." });
    await audit(u.workspaceId, u.id, "session.hint", { sid });
    return getSession(u, sid);
  }
  await addMessage(sid, "user", { text: t, ...(attachments.length ? { attachments } : {}) });
  // With a model configured the AI answers (streamed); the stored placeholder is the acknowledgement.
  if (agentModel()) { supersedeReplies(sid); await startReply(s, t, attachments, receivedAt); return getSession(u, sid); }
  const reply = s.state === "clarifying" ? "Please answer the questions above so I can build the plan." :
    s.state === "ready" ? "The plan is ready. Press Start to queue it, or answer a question again to change the plan." :
    `This session is ${s.state}. I only handle QA work for ${new URL(s.target_url).host} here.`;
  await addMessage(sid, "ai", { text: reply });
  return getSession(u, sid);
}
export async function start(u: AuthUser, sid: string) {
  const s = await load(u, sid);
  if (s.state !== "ready" || !s.intake.plan) throw err(409, `cannot start: session is ${s.state}`);
  await assertAllowed(u.workspaceId, s.target_url);
  await save(sid, "ready", { ...s.intake, queuedAt: new Date().toISOString() });
  await enqueueRun(sid, { createdBy: u.id }); // creates the run record (the session becomes "queued") and queues it
  await addMessage(sid, "system", { text: "Run queued." });
  await audit(u.workspaceId, u.id, "session.start", { sid });
  return getSession(u, sid);
}
/**
 * Runs a session again after its run failed or was interrupted (the dead-letter list's "Retry"). The new run records
 * which run it retries. Cancelled runs and finished runs are not retried here: "rerun" in the chat starts a new session.
 */
export async function retry(u: AuthUser, runId: string) {
  const r = await getRun(runId);
  if (!r || r.workspace_id !== u.workspaceId) throw err(404, "run not found");
  if (!(DEAD_STATES as string[]).includes(r.state)) throw err(409, `only failed or interrupted runs can be retried (this one is ${r.state})`);
  const s = await load(u, r.session_id);
  if (!s.intake.plan) throw err(409, "the session has no plan to run");
  await assertAllowed(u.workspaceId, s.target_url);
  const { cancel: _c, ...intake } = s.intake as Intake & { cancel?: boolean };
  await save(r.session_id, s.state, { ...intake, queuedAt: new Date().toISOString() } as Intake);
  const run = await enqueueRun(r.session_id, { createdBy: u.id, retryOf: r.id });
  await addMessage(r.session_id, "system", { text: `Retrying the ${r.state} run (${r.error ? r.error.slice(0, 120) : "no error recorded"}).` });
  await audit(u.workspaceId, u.id, "run.retry", { sid: r.session_id, run: run.id, retryOf: r.id });
  return getSession(u, r.session_id);
}
/** Stops a queued or running session: a run that has not started ends now; a running one stops at the runner's next check. */
export async function cancel(u: AuthUser, sid: string) {
  const s = await load(u, sid);
  if (s.state !== "queued" && s.state !== "running") throw err(409, `nothing to cancel (session is ${s.state})`);
  await db().query("UPDATE app_test_sessions SET intake = intake || '{\"cancel\": true}'::jsonb, updated_at=now() WHERE id=$1", [sid]);
  const run = await activeRunOf(sid);
  if (!run || run.state === "queued" || run.state === "retrying") {
    if (run) await transition(run.id, "cancelled", { outcome: "cancelled", error_kind: "cancelled", error: "cancelled before it started", finished: true });
    else await db().query("UPDATE app_test_sessions SET state='failed', updated_at=now() WHERE id=$1", [sid]);
    await addMessage(sid, "system", { text: "Run cancelled before it started." });
  }
  await audit(u.workspaceId, u.id, "session.cancel", { sid });
  return getSession(u, sid);
}
