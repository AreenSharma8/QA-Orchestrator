import fs from "node:fs";
import path from "node:path";
import { db, audit } from "./db.ts";
import type { AuthUser } from "./auth.ts";
import { decryptSecret, encryptSecret, newId } from "./security.ts";
import { isPrivateHost } from "../scope.ts";
import { runsDir } from "./jobs.ts";
import type { Defect } from "./bus.ts";

/**
 * Week 4: Jira bug-report drafts from defects, reviewed and edited by a person, then pushed with Jira REST API v3
 * (create issue with an Atlassian Document Format description, then attach the annotated PNG and a HAR).
 * The Jira API token is encrypted in app_settings (not in the test-data vault, so the AI agent can never type it).
 */
const err = (status: number, m: string) => Object.assign(new Error(m), { status });
export interface JiraSettings { baseUrl: string; email: string; projectKey: string; issueType: string; labels: string[]; priorities: Record<string, string>; token?: { iv: string; ciphertext: string; tag: string } }
export const DEFAULT_PRIORITIES: Record<string, string> = { http_5xx: "High", page_error: "High", ui_error: "High", check_failed: "Medium", expectation_failed: "Medium", http_4xx: "Medium", request_failed: "Medium", console_error: "Low" };

// ---------------- settings ----------------
async function rawSettings(ws: string): Promise<JiraSettings | undefined> {
  return (await db().query("SELECT value FROM app_settings WHERE workspace_id=$1 AND key='jira'", [ws])).rows[0]?.value;
}
/** What the UI may see: never the token, only whether one is set. */
export async function getJiraSettings(ws: string) {
  const s = await rawSettings(ws);
  if (!s) return { configured: false as const, priorities: DEFAULT_PRIORITIES };
  const { token, ...rest } = s;
  return { configured: true as const, ...rest, hasToken: !!token };
}
function checkBaseUrl(raw: string): string {
  let u: URL; try { u = new URL(raw); } catch { throw err(400, "Jira URL is not valid"); }
  const local = isPrivateHost(u.hostname);
  if (local && process.env.QA_ALLOW_PRIVATE !== "1") throw err(400, "Private/local Jira URLs need QA_ALLOW_PRIVATE=1 (e.g. the mock Jira)");
  if (u.protocol !== "https:" && !local) throw err(400, "Jira URL must use https");
  if (u.username || u.password) throw err(400, "Put the credentials in the email and token fields, not the URL");
  return u.origin;
}
export async function saveJiraSettings(u: AuthUser, b: Record<string, unknown>) {
  const cur = await rawSettings(u.workspaceId);
  const s: JiraSettings = {
    baseUrl: checkBaseUrl(String(b.baseUrl ?? cur?.baseUrl ?? "")),
    email: String(b.email ?? cur?.email ?? "").trim(),
    projectKey: String(b.projectKey ?? cur?.projectKey ?? "").trim().toUpperCase(),
    issueType: String(b.issueType ?? cur?.issueType ?? "Bug").trim() || "Bug",
    labels: (Array.isArray(b.labels) ? b.labels : cur?.labels ?? ["qa-orchestrator"]).map(String).map((x) => x.trim().replace(/\s+/g, "-")).filter(Boolean).slice(0, 10),
    priorities: { ...DEFAULT_PRIORITIES, ...(cur?.priorities ?? {}), ...((b.priorities as Record<string, string>) ?? {}) },
    token: cur?.token,
  };
  if (!/^[^\s@]+@[^\s@]+$/.test(s.email)) throw err(400, "Jira account email is required");
  if (!/^[A-Z][A-Z0-9_]{1,9}$/.test(s.projectKey)) throw err(400, "Project key looks like QA or WEB");
  if (typeof b.token === "string" && b.token.trim()) s.token = encryptSecret(b.token.trim(), `jira:${u.workspaceId}`);
  if (!s.token) throw err(400, "Jira API token is required");
  await db().query("INSERT INTO app_settings(workspace_id,key,value) VALUES ($1,'jira',$2) ON CONFLICT (workspace_id,key) DO UPDATE SET value=EXCLUDED.value", [u.workspaceId, JSON.stringify(s)]);
  await audit(u.workspaceId, u.id, "settings.jira", { baseUrl: s.baseUrl, projectKey: s.projectKey, tokenChanged: typeof b.token === "string" && !!b.token });
  return getJiraSettings(u.workspaceId);
}

// ---------------- Jira REST client ----------------
async function client(ws: string) {
  const s = await rawSettings(ws);
  if (!s?.token) throw err(409, "Jira is not configured for this workspace (Settings → Jira)");
  const auth = "Basic " + Buffer.from(`${s.email}:${decryptSecret(s.token, `jira:${ws}`)}`).toString("base64");
  const call = async (method: string, p: string, body?: BodyInit, headers: Record<string, string> = {}) => {
    const r = await fetch(`${s.baseUrl}${p}`, { method, body, headers: { authorization: auth, accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(60_000) })
      .catch((e: Error) => { throw err(502, `Jira not reachable: ${e.message}`); });
    const text = await r.text(); let j: unknown; try { j = JSON.parse(text); } catch { j = text; }
    if (!r.ok) {
      const e = j as { errorMessages?: string[]; errors?: Record<string, string> };
      throw err(r.status === 401 || r.status === 403 ? 502 : 400, `Jira ${r.status}: ${[...(e.errorMessages ?? []), ...Object.entries(e.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join("; ") || String(text).slice(0, 200)}`);
    }
    return j;
  };
  return { s, call };
}
export async function testJira(ws: string) {
  const { s, call } = await client(ws);
  const me = (await call("GET", "/rest/api/3/myself")) as { displayName?: string };
  const p = (await call("GET", `/rest/api/3/project/${s.projectKey}`)) as { name?: string; issueTypes?: { name: string }[] };
  const types = (p.issueTypes ?? []).map((t) => t.name);
  return { ok: true, user: me.displayName ?? "", project: p.name ?? s.projectKey, issueTypeOk: !types.length || types.includes(s.issueType), issueTypes: types };
}

// ---------------- drafts ----------------
const EXPECTED: Record<string, (d: Defect) => string> = {
  http_5xx: () => "The request succeeds (2xx) and the page shows its data.",
  http_4xx: () => "The page and its API calls return successful responses.",
  request_failed: () => "The request completes.",
  console_error: () => "No errors in the browser console.",
  page_error: () => "No uncaught JavaScript exceptions.",
  ui_error: () => "The page loads without showing an error message.",
  expectation_failed: (d) => d.title.replace(/^(Expectation|AI check) not met:\s*/, ""),
  check_failed: (d) => /^Slow page/.test(d.title) ? "The page is ready and its requests settle within 10 seconds." : /Broken image/.test(d.title) ? "All images load." : /Login/.test(d.title) ? "The test account can sign in." : /Cart/.test(d.title) ? "The cart shows the item and a total." : "The check passes.",
};
interface RunStep { text: string; status: string; at: string }
/** Steps a person can follow: the navigation and actions that led up to the defect, then what to observe. */
function reproSteps(steps: RunStep[], d: Defect, target: string): string[] {
  const cutoff = new Date(Date.parse(d.at) + 1500).toISOString(); // steps logged just after the detection belong to it
  const before = steps.filter((s) => s.at <= cutoff && /^(Opened|Back to the start page|Tried|Clicked|Selected|Filled|Logged in|AI step \d+: (click|fill|goto|scroll))/.test(s.text));
  const out = [`Open ${target}`];
  for (const s of before.slice(-8)) {
    const t = s.text.replace(/^AI step \d+: /, "").replace(/ — .*$/, "").replace(/\s*\((HTTP|page ready)[^)]*\)\s*$/, "").replace(/: (\S+) \(HTTP.*$/, ": $1");
    if (out.at(-1) !== t) out.push(t);
  }
  out.push(`Observe: ${d.title}`);
  return out.slice(0, 10);
}
export function buildDraft(d: Defect, ctx: { target: string; profile: string; steps: RunStep[]; net: { id: number; method: string; url: string; status: number; ms: number; responseBody?: string }[]; model?: string }, s?: Pick<JiraSettings, "priorities" | "labels">) {
  // An on-page error without a request of its own: name the API response that carried the same message, if any.
  const needle = d.kind === "ui_error" ? d.detail.slice(0, 40) : "";
  const req = d.requestId ? ctx.net.find((n) => n.id === d.requestId) : needle.length >= 12 ? ctx.net.find((n) => n.responseBody?.includes(needle)) : undefined;
  const path = (() => { try { return new URL(d.url).pathname; } catch { return d.url; } })();
  const summary = `[QA] ${d.title}`.replace(/\s+/g, " ").slice(0, 240);
  const reqText = req ? `${req.method} ${req.url} returned HTTP ${req.status || "no response"} after ${req.ms} ms.${req.responseBody ? `\n${req.responseBody.slice(0, 800)}` : ""}` : "";
  const actual = d.requestId ? reqText : req ? `The page shows: ${d.detail.slice(0, 300)}\nIt comes from this response: ${reqText}` : d.detail.slice(0, 1200);
  const lines = [
    "## Summary", `${d.title} (on ${path}).`,
    "## Steps to reproduce", ...reproSteps(ctx.steps, d, ctx.target).map((t, i) => `${i + 1}. ${t}`),
    "## Expected result", (EXPECTED[d.kind] ?? (() => "The check passes."))(d),
    "## Actual result", actual,
    "## Environment", `URL: ${d.url}`, `Browser: headless Chromium, ${ctx.profile} profile`, `Detected: ${d.at}`, `Defect type: ${d.kind}${d.source === "ai" ? ` (verdict by the AI agent ${ctx.model ?? ""}; reviewed before filing)` : ""}`,
    "## Evidence", `${d.screenshot ? "Annotated screenshot attached (the element involved is boxed in red). " : ""}HAR network trace attached.`,
  ];
  return { summary, description: lines.join("\n"), priority: (s?.priorities ?? DEFAULT_PRIORITIES)[d.kind] ?? "Medium", labels: [...(s?.labels ?? ["qa-orchestrator"]), d.kind.replace(/_/g, "-"), ...(d.source === "ai" ? ["ai-verdict"] : [])] };
}

const readJson = <T>(f: string, dflt: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
/** Creates drafts for every defect of a finished run (idempotent: existing drafts are kept as edited). */
export async function createDrafts(ws: string, sid: string) {
  const row = (await db().query("SELECT target_url, run, intake FROM app_test_sessions WHERE id=$1 AND workspace_id=$2", [sid, ws])).rows[0];
  if (!row) throw err(404, "session not found");
  const dir = path.join(runsDir(), sid);
  const defects = readJson<Defect[]>(path.join(dir, "defects.json"), []);
  const net = readJson<{ id: number; method: string; url: string; status: number; ms: number; responseBody?: string }[]>(path.join(dir, "network.json"), []);
  const settings = await rawSettings(ws);
  for (const d of defects) {
    const dr = buildDraft(d, { target: row.target_url, profile: row.run?.profile ?? "desktop", steps: row.run?.steps ?? [], net, model: row.run?.agent?.model }, settings);
    await db().query(`INSERT INTO app_drafts(id, workspace_id, session_id, defect_id, summary, description, priority, labels, attach_png)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (session_id, defect_id) DO NOTHING`,
      [newId("dr"), ws, sid, d.id, dr.summary, dr.description, dr.priority, JSON.stringify(dr.labels), !!d.screenshot]);
  }
  return listDrafts(ws, sid);
}
export async function listDrafts(ws: string, sid: string) {
  return (await db().query("SELECT * FROM app_drafts WHERE workspace_id=$1 AND session_id=$2 ORDER BY created_at, defect_id", [ws, sid])).rows;
}
export async function updateDraft(u: AuthUser, id: string, b: Record<string, unknown>) {
  const d = (await db().query("SELECT status FROM app_drafts WHERE id=$1 AND workspace_id=$2", [id, u.workspaceId])).rows[0];
  if (!d) throw err(404, "draft not found");
  if (d.status === "exported") throw err(409, "already exported to Jira; edit it there");
  const summary = b.summary === undefined ? undefined : String(b.summary).trim();
  if (summary !== undefined && (!summary || summary.length > 250)) throw err(400, "summary: 1-250 characters");
  const description = b.description === undefined ? undefined : String(b.description).slice(0, 30_000);
  const labels = b.labels === undefined ? undefined : JSON.stringify((Array.isArray(b.labels) ? b.labels : String(b.labels).split(",")).map((x) => String(x).trim().replace(/\s+/g, "-")).filter(Boolean).slice(0, 10));
  await db().query(`UPDATE app_drafts SET summary=COALESCE($3,summary), description=COALESCE($4,description), priority=COALESCE($5,priority), labels=COALESCE($6::jsonb,labels),
    attach_png=COALESCE($7,attach_png), attach_har=COALESCE($8,attach_har), updated_at=now() WHERE id=$1 AND workspace_id=$2`,
    [id, u.workspaceId, summary ?? null, description ?? null, b.priority === undefined ? null : String(b.priority).slice(0, 30), labels ?? null,
      typeof b.attach_png === "boolean" ? b.attach_png : null, typeof b.attach_har === "boolean" ? b.attach_har : null]);
  return (await db().query("SELECT * FROM app_drafts WHERE id=$1", [id])).rows[0];
}

/** Plain text with "## " headings, "1. " steps and "- " bullets -> Atlassian Document Format. */
export function toAdf(text: string) {
  const content: unknown[] = []; let list: { type: string; content: unknown[] } | undefined;
  const para = (t: string) => ({ type: "paragraph", content: t ? [{ type: "text", text: t }] : [] });
  for (const line of text.split("\n")) {
    const h = /^##\s+(.*)$/.exec(line), ol = /^\d+\.\s+(.*)$/.exec(line), ul = /^[-•]\s+(.*)$/.exec(line);
    if (ol || ul) {
      const type = ol ? "orderedList" : "bulletList";
      if (!list || list.type !== type) { list = { type, content: [] }; content.push(list); }
      list.content.push({ type: "listItem", content: [para((ol ?? ul)![1])] });
      continue;
    }
    list = undefined;
    if (h) content.push({ type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: h[1] }] });
    else if (line.trim()) content.push(para(line));
  }
  return { type: "doc", version: 1, content };
}
/** A HAR cut to the minute around the defect, so the attachment stays small and on topic. */
function harAround(dir: string, at: string): Buffer | undefined {
  const full = readJson<{ log: { entries: { startedDateTime: string }[] } } | null>(path.join(dir, "network.har"), null);
  if (!full) return undefined;
  const t = Date.parse(at);
  const entries = full.log.entries.filter((e) => Math.abs(Date.parse(e.startedDateTime) - t) <= 60_000);
  return Buffer.from(JSON.stringify({ ...full, log: { ...full.log, entries: entries.length ? entries : full.log.entries.slice(-50) } }));
}

export async function pushDraft(u: AuthUser, id: string) {
  // Claim the draft first so two clicks cannot create two tickets.
  const d = (await db().query("UPDATE app_drafts SET status='failed', error='push in progress', updated_at=now() WHERE id=$1 AND workspace_id=$2 AND status<>'exported' AND (error IS DISTINCT FROM 'push in progress' OR updated_at < now() - interval '5 minutes') RETURNING *", [id, u.workspaceId])).rows[0];
  if (!d) {
    const cur = (await db().query("SELECT status FROM app_drafts WHERE id=$1 AND workspace_id=$2", [id, u.workspaceId])).rows[0];
    throw err(cur ? 409 : 404, cur ? (cur.status === "exported" ? "already exported" : "a push for this draft is already running") : "draft not found");
  }
  try {
    const { s, call } = await client(u.workspaceId);
    const fields = { project: { key: s.projectKey }, issuetype: { name: s.issueType }, summary: d.summary, description: toAdf(d.description), labels: d.labels, ...(d.priority ? { priority: { name: d.priority } } : {}) };
    let created: { id: string; key: string };
    try { created = (await call("POST", "/rest/api/3/issue", JSON.stringify({ fields }), { "content-type": "application/json" })) as { id: string; key: string }; }
    catch (e) { // some projects hide the priority field; retry once without it
      if (!/priority/i.test((e as Error).message)) throw e;
      const { priority: _p, ...rest } = fields; created = (await call("POST", "/rest/api/3/issue", JSON.stringify({ fields: rest }), { "content-type": "application/json" })) as { id: string; key: string };
    }
    const dir = path.join(runsDir(), d.session_id), defect = readJson<Defect[]>(path.join(dir, "defects.json"), []).find((x) => x.id === d.defect_id);
    const form = new FormData(); let files = 0;
    if (d.attach_png && defect?.screenshot && fs.existsSync(path.join(dir, defect.screenshot))) { form.append("file", new Blob([new Uint8Array(fs.readFileSync(path.join(dir, defect.screenshot)))], { type: "image/png" }), `${d.defect_id}-annotated.png`); files++; }
    const har = d.attach_har && defect ? harAround(dir, defect.at) : undefined;
    if (har) { form.append("file", new Blob([new Uint8Array(har)], { type: "application/json" }), `${d.defect_id}-network.har`); files++; }
    let attachNote = "";
    if (files) await call("POST", `/rest/api/3/issue/${created.key}/attachments`, form, { "x-atlassian-token": "no-check" }).catch((e: Error) => { attachNote = ` (issue created, attachments failed: ${e.message})`; });
    const url = `${s.baseUrl}/browse/${created.key}`;
    await db().query("UPDATE app_drafts SET status='exported', jira_key=$3, jira_url=$4, error=$5, exported_by=$6, exported_at=now(), updated_at=now() WHERE id=$1 AND workspace_id=$2",
      [id, u.workspaceId, created.key, url, attachNote || null, u.id]);
    await audit(u.workspaceId, u.id, "jira.push", { draft: id, key: created.key, attachments: files });
  } catch (e) {
    await db().query("UPDATE app_drafts SET status='failed', error=$3, updated_at=now() WHERE id=$1 AND workspace_id=$2", [id, u.workspaceId, (e as Error).message.slice(0, 500)]);
    throw e;
  }
  return (await db().query("SELECT * FROM app_drafts WHERE id=$1", [id])).rows[0];
}
/** Exported tickets log for the workspace. */
export async function exportsLog(ws: string) {
  return (await db().query(`SELECT d.id, d.jira_key, d.jira_url, d.summary, d.priority, d.exported_at, d.error, d.session_id, s.target_url, u.email AS exported_by
      FROM app_drafts d JOIN app_test_sessions s ON s.id=d.session_id LEFT JOIN app_users u ON u.id=d.exported_by
     WHERE d.workspace_id=$1 AND d.status='exported' ORDER BY d.exported_at DESC LIMIT 500`, [ws])).rows;
}
