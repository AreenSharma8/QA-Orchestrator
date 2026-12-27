import { tidyAiReason } from "@qa/core/ai-text.ts";
import fs from "node:fs";
import path from "node:path";
import type { Defect } from "@qa/core/events.ts";
import { db } from "./db.ts";
import { rawFindings } from "./registry.ts";

/**
 * The evidence of one registry defect, for the Defects page: the latest completed run that checked it (seen or not),
 * and from the latest run that SAW it, each occurrence with its page, screenshot and steps to reproduce. The steps are
 * written from what the run itself recorded (a test case's own steps, the explorer's click path to the state, the
 * request and its answer, the rule that failed), never made up.
 */
export interface Occurrence { id: string; title: string; url: string; page: string; screenshot?: string; steps: string[]; expected?: string; actual?: string; detail: string; environment?: string }
export interface DefectEvidence {
  bug: string; latest?: { sessionId: string; at: string; seen: boolean; covered: boolean; status: string; reason?: string };
  seenIn?: { sessionId: string; at: string };
  occurrences: Occurrence[];
}
const readJson = <T>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const pathOf = (u: string) => { try { const x = new URL(u); return `${x.pathname}${x.search}`; } catch { return u; } };
const line = (detail: string, label: string) => new RegExp(`^${label}:\\s*(.+)$`, "im").exec(detail)?.[1]?.trim();

interface GraphState { id: string; url: string; parent?: { state: string; element: string }; elements: { id: string; name: string; role: string }[] }
interface GraphFinding { playbook: string; check: string; state?: string; element?: string; elementName?: string; expected?: string; actual?: string; description?: string }
/** The clicks that lead from the start to a state of the explorer's graph (its first way there). */
function clickPath(states: Map<string, GraphState>, stateId: string): string[] {
  const out: string[] = []; let s = states.get(stateId), guard = 0;
  while (s?.parent && guard++ < 12) {
    const from = states.get(s.parent.state), el = from?.elements.find((e) => e.id === s!.parent!.element);
    out.unshift(`On ${pathOf(from?.url ?? "")}, click the ${el?.role ?? "control"} "${(el?.name ?? s.parent.element).slice(0, 60)}".`);
    s = from;
  }
  if (s) out.unshift(`Open ${s.url}.`);
  return out;
}

/** Steps to reproduce one raw defect of a run, from that run's files. */
export function reproSteps(d: Defect, dir: string): { steps: string[]; expected?: string; actual?: string } {
  const detail = d.detail ?? "", url = d.url, o = d.origin ?? {}, steps: string[] = [];
  const expected = line(detail, "Expected"), actual = line(detail, "Got") ?? line(detail, "Actual");
  const grid = /^\[([^\]]+)\]/.exec(d.title)?.[1];
  if (grid) return { steps: [`Open ${url} in ${grid.split("·")[0].trim()} at the "${grid.split("·")[1]?.trim() ?? ""}" screen size.`, `Look for: ${d.title.replace(/^\[[^\]]+\]\s*/, "")}.`, ...(detail ? [`Seen: ${detail.split("\n")[0].slice(0, 200)}`] : [])], expected, actual };
  switch (d.kind) {
    case "http_5xx": case "http_4xx": return { steps: [`Open ${url}.`, "Open the browser's DevTools → Network.", `${d.title}.`, ...(detail ? [`The answer starts with: ${detail.replace(/\s+/g, " ").slice(0, 160)}`] : [])], expected: "an answer below 400", actual: d.title };
    case "request_failed": return { steps: [`Open ${url}.`, "Open DevTools → Network.", `${d.title}: ${detail.slice(0, 120) || "no answer"}.`], expected: "the request is answered", actual: detail.slice(0, 160) || "no answer" };
    case "console_error": return { steps: [`Open ${url}.`, "Open DevTools → Console.", `The console shows: ${(detail || d.title).split("\n")[0].slice(0, 200)}`], expected: "no console error", actual: (detail || d.title).split("\n")[0].slice(0, 200) };
    case "page_error": return { steps: [`Open ${url}.`, "Open DevTools → Console.", `An uncaught error is thrown: ${(detail || d.title).split("\n")[0].slice(0, 200)}`], expected: "no uncaught error", actual: (detail || d.title).split("\n")[0].slice(0, 200) };
    case "ui_error": return { steps: [`Open ${url}.`, `The page shows an error message: ${d.title.replace(/^Error shown on [^:]+:\s*/, "")}`], expected: "no error message", actual: d.title };
    case "expectation_failed": { const saw = tidyAiReason(detail.split("\n")[0].replace(/\s*\(verdict by [^)]*\)\s*$/, "")) || "(the AI gave no usable reason)";
      return { steps: [`Open ${url}.`, `Check: ${d.title.replace(/^(AI (check|quest)|Expectation) not met:\s*/, "")}`, `What the AI saw: ${saw}`, "This is an AI judgment: confirm it by looking at the page."], expected: line(detail, "Success criteria"), actual: saw }; }
  }
  // check_failed: by where it came from.
  const pb = o.playbook ?? "", ck = o.check ?? "";
  if (pb === "a11y") return { steps: [`Open ${url}.`, `Run axe-core (or the browser's accessibility checker) for the WCAG rule "${ck}".`, `It reports: ${(o.element ?? detail.split("\n")[0]).slice(0, 160)}`], expected: `no violation of ${ck}`, actual: actual ?? detail.split("\n")[0].slice(0, 200) };
  if (pb === "a11y_operated") return { steps: [`Open ${url}.`, ck.startsWith("kbd") ? "Press Tab repeatedly from the top of the page, without the mouse." : "Set the browser window to 320 px wide (or zoom to 400 %).", `Seen: ${detail.split("\n")[0].slice(0, 200)}`], expected, actual };
  if (pb === "security" && (/^code:/.test(ck) || /vulnerable_dependency/.test(ck))) { const pkg = /dependency: (.+)@[^@]+$/.exec(d.title)?.[1];
    return { steps: [`Open ${line(detail, "Where") ?? "the lockfile"} in the site's repository.`, pkg ? `Run "npm ls ${pkg}" and "npm audit" in that folder.` : `Look for: ${d.title.replace(/^Security:\s*/, "")}.`], expected: line(detail, "Fix"), actual: detail.split("\n")[0].slice(0, 300) }; }
  if (pb === "security" && /plain_http/.test(ck)) return { steps: [`Open ${url.replace(/^https:/, "http:")} (with http, not https), or run: curl -I ${url.replace(/^https:/, "http:")}`, "The page itself is served; the address does not change to https."], expected: "a redirect to the https address", actual: detail.split("\n")[0].slice(0, 300) };
  if (pb === "security") return { steps: [`Request ${url} (DevTools → Network, or curl -I).`, `Read the response${/header/.test(ck) ? " headers" : ""}: ${d.title.replace(/^Security:\s*/, "")}.`, ...(line(detail, "Where") ? [`Where: ${line(detail, "Where")}`] : [])], expected: line(detail, "Fix") ? `The check passes; the scanner's remedy: ${line(detail, "Fix")}` : undefined, actual: `${d.title.replace(/^Security:\s*/, "")} (${url})` };
  if (pb === "link") return { steps: [`Open ${url}.`, `Find the link "${line(detail, "Link text") ?? "(no text)"}" and open it (it points to ${line(detail, "Target") ?? o.element ?? "another site"}).`, `It answers: ${line(detail, "Got") ?? "an error"}.`],
    expected: line(detail, "Expected") ?? "the linked page opens", actual: line(detail, "Got") };
  if (pb === "seo") return { steps: [`Open view-source:${url}.`, `Look for: ${d.title.replace(/^SEO:\s*/, "")}.`, ...(actual ? [`Found: ${actual}`] : [])], expected, actual };
  if (pb === "api_contract") return { steps: [`Call ${o.element ?? "the operation"} the way the site does (DevTools → Network shows the request).`, `Compare the answer with the API description: ${actual ?? detail.split("\n")[0]}.`], expected, actual };
  if (pb === "latency" && ck === "interaction") {
    const target = /Slowest: "([^"]*)"/.exec(detail)?.[1];
    return { steps: [`Open ${url} with DevTools → Performance recording.`, target ? `Click "${target}".` : "Click the page's controls.", "Read the interaction's time until the next paint (Interactions track)."],
      expected: expected ?? "the page responds within 200 ms", actual: actual ?? detail.split("\n")[0].slice(0, 200) };
  }
  if (pb === "latency") return { steps: [`Open ${url} with DevTools → Performance (or Network) recording.`, `Time until the page is usable: ${detail.split(/\.\s/)[0].slice(0, 200)}.`], expected: "ready within the limit", actual: detail.split(/\.\s/)[0].slice(0, 200) };
  if (pb === "data_integrity" || pb === "telemetry") return { steps: [detail.split("\n")[0].slice(0, 240)], expected, actual };
  if (pb === "test_case") {
    const id = /\b(TC-\d+)\b/.exec(`${d.title} ${detail}`)?.[1];
    const c = id ? readJson<{ id: string; steps: string[]; expected: string; page: string }[]>(path.join(dir, "explore", "test-cases.json"), []).find((x) => x.id === id) : undefined;
    if (c) return { steps: [`Open ${new URL(c.page, url).toString()}.`, ...c.steps.map((s) => `${s.replace(/\.$/, "")}.`)], expected: c.expected, actual: actual ?? detail.split("\n")[0].slice(0, 200) };
  }
  if (pb === "journey" || pb === "survey") return { steps: [`Open ${url}.`, `Follow the ${pb === "survey" ? "sign-up" : "journey"} step: ${d.title.replace(/^(Journey|Sign-up) · /, "")}.`], expected, actual };
  // An explorer check after acting on a control: the click path to the state, then the action.
  const g = readJson<{ states?: GraphState[]; findings?: GraphFinding[] } | null>(path.join(dir, "explore", "graph.json"), null);
  if (g?.states && pb) {
    const f = (g.findings ?? []).find((x) => x.playbook === pb && x.check === ck && (!o.element || x.elementName === o.element || x.element === o.element));
    const states = new Map(g.states.map((s) => [s.id, s]));
    if (f?.state) {
      const el = states.get(f.state)?.elements.find((e) => e.id === f.element);
      steps.push(...clickPath(states, f.state), `Click the ${el?.role ?? "control"} "${(f.elementName ?? el?.name ?? "").slice(0, 60)}".`);
      return { steps, expected: f.expected ?? expected, actual: f.actual ?? actual };
    }
  }
  return { steps: [`Open ${url}.`, ...(o.element ? [`Use "${o.element.slice(0, 60)}".`] : []), `Seen: ${(detail || d.title).split("\n")[0].slice(0, 200)}`], expected, actual };
}

/** The Defects page's evidence for one BUG number: the latest run that checked it, and the occurrences of the latest run that saw it. */
export async function defectEvidence(workspaceId: string, project: string, bugNo: number, dirOf: (sessionId: string) => Promise<string>): Promise<DefectEvidence | undefined> {
  const proj = project.replace(/^www\./, "");
  const r = (await db().query("SELECT fingerprint FROM app_defect_registry WHERE workspace_id=$1 AND project=$2 AND bug_no=$3", [workspaceId, proj, bugNo])).rows[0] as { fingerprint: string } | undefined;
  if (!r) return undefined;
  const obs = (await db().query(`SELECT o.session_id, o.observed_at, o.seen, o.covered, o.status, o.status_reason, o.defect_ids FROM app_defect_observations o
    JOIN app_test_sessions s ON s.id = o.session_id WHERE o.workspace_id=$1 AND o.project=$2 AND o.fingerprint=$3 ORDER BY o.observed_at DESC LIMIT 30`, [workspaceId, proj, r.fingerprint])).rows as
    { session_id: string; observed_at: Date; seen: boolean; covered: boolean; status: string; status_reason: string | null; defect_ids: string[] }[];
  const out: DefectEvidence = { bug: `BUG-${String(bugNo).padStart(4, "0")}`, occurrences: [] };
  if (obs[0]) out.latest = { sessionId: obs[0].session_id, at: new Date(obs[0].observed_at).toISOString(), seen: obs[0].seen, covered: obs[0].covered, status: obs[0].status, reason: obs[0].status_reason ?? undefined };
  const seen = obs.find((o) => o.seen && o.defect_ids?.length);
  if (!seen) return out;
  out.seenIn = { sessionId: seen.session_id, at: new Date(seen.observed_at).toISOString() };
  const dir = await dirOf(seen.session_id).catch(() => "");
  if (!dir || !fs.existsSync(dir)) return out;
  const raw = new Map(rawFindings(dir, proj).map((d) => [d.id, d]));
  for (const id of seen.defect_ids.slice(0, 8)) {
    const d = raw.get(id); if (!d) continue;
    const shot = d.screenshot && fs.existsSync(path.resolve(dir, d.screenshot)) ? d.screenshot.split(path.sep).join("/") : undefined;
    const rs = reproSteps(d as Defect & { origin?: Record<string, string> }, dir);
    out.occurrences.push({ id: d.id, title: d.title, url: d.url, page: pathOf(d.url), ...(shot ? { screenshot: shot } : {}), detail: (d.detail ?? "").slice(0, 600), steps: rs.steps, expected: rs.expected, actual: rs.actual,
      ...(/^\[([^\]]+)\]/.exec(d.title)?.[1] ? { environment: /^\[([^\]]+)\]/.exec(d.title)![1] } : {}) });
  }
  return out;
}
