import http from "node:http";
import crypto from "node:crypto";

/**
 * Mock Jira Cloud (REST API v3) for local use and tests: the calls the orchestrator makes, with Jira's auth and
 * validation rules (Basic auth email:token, X-Atlassian-Token: no-check on attachments, ADF descriptions, known project
 * and issue type). Issues live in memory. /browse/<KEY> shows a ticket with its attachments, like Jira does.
 */
export interface MockIssue { id: string; key: string; fields: { summary: string; description: unknown; priority?: { name: string }; labels?: string[]; issuetype: { name: string }; project: { key: string } }; attachments: { id: string; filename: string; mimeType: string; size: number; data: Buffer }[]; created: string }
export interface MockJiraOptions { email?: string; token?: string; projects?: Record<string, string[]> }

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
/** Minimal ADF -> text for the browse page. */
function adfText(n: unknown): string {
  const node = n as { type?: string; text?: string; content?: unknown[] };
  if (!node || typeof node !== "object") return "";
  if (node.type === "text") return node.text ?? "";
  const inner = (node.content ?? []).map(adfText).join(node.type === "bulletList" || node.type === "orderedList" ? "\n" : "");
  if (node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock" || node.type === "bulletList" || node.type === "orderedList") return inner + "\n";
  if (node.type === "listItem") return "• " + inner.trim();
  return inner;
}
/** multipart/form-data parser good enough for file uploads. */
function parseMultipart(body: Buffer, boundary: string) {
  const parts: { name: string; filename?: string; type: string; data: Buffer }[] = [];
  const sep = Buffer.from(`--${boundary}`);
  let i = body.indexOf(sep);
  while (i >= 0) {
    const next = body.indexOf(sep, i + sep.length);
    if (next < 0) break;
    const part = body.subarray(i + sep.length + 2, next - 2); // skip CRLF after boundary and before next
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd > 0) {
      const head = part.subarray(0, headEnd).toString();
      const name = /name="([^"]*)"/.exec(head)?.[1] ?? "", filename = /filename="([^"]*)"/.exec(head)?.[1];
      parts.push({ name, filename, type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] ?? "application/octet-stream", data: part.subarray(headEnd + 4) });
    }
    i = next;
  }
  return parts;
}

export async function startMockJira(port = 0, o: MockJiraOptions = {}) {
  const email = o.email ?? "qa-bot@example.test", token = o.token ?? "mock-jira-token";
  const projects = o.projects ?? { QA: ["Bug", "Task"] };
  const issues: MockIssue[] = []; const counters: Record<string, number> = {};
  const calls: { method: string; path: string; status: number }[] = [];
  let base = "";
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const send = (status: number, obj: unknown, type = "application/json") => { calls.push({ method: req.method!, path: u.pathname, status }); res.writeHead(status, { "content-type": type }); res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
    const err = (status: number, messages: string[], errors: Record<string, string> = {}) => send(status, { errorMessages: messages, errors });

    // ---- browse pages (no auth, like opening a ticket link in the demo) ----
    if (req.method === "GET" && u.pathname === "/") return send(200, `<h1>Mock Jira</h1><ul>${issues.map((i) => `<li><a href="/browse/${i.key}">${i.key}</a> ${esc(i.fields.summary)}</li>`).join("") || "<li>No issues yet</li>"}</ul>`, "text/html");
    const browse = /^\/browse\/([A-Z]+-\d+)$/.exec(u.pathname);
    if (req.method === "GET" && browse) {
      const i = issues.find((x) => x.key === browse[1]); if (!i) return send(404, "not found", "text/plain");
      return send(200, `<!doctype html><meta charset=utf-8><title>${i.key}</title><body style="font:14px system-ui;max-width:980px;margin:24px auto">
        <p><a href="/">Mock Jira</a> / ${i.fields.project.key} / <b>${i.key}</b></p><h1>${esc(i.fields.summary)}</h1>
        <p>Type: ${esc(i.fields.issuetype.name)} · Priority: ${esc(i.fields.priority?.name ?? "-")} · Labels: ${esc((i.fields.labels ?? []).join(", ") || "-")} · Created ${i.created}</p>
        <pre style="white-space:pre-wrap;background:#f4f5f7;padding:12px;border-radius:6px">${esc(adfText(i.fields.description))}</pre>
        <h3>Attachments (${i.attachments.length})</h3>${i.attachments.map((a) => `<p><a href="/attachment/${a.id}">${esc(a.filename)}</a> (${a.mimeType}, ${a.size} bytes)</p>${a.mimeType.startsWith("image/") ? `<img src="/attachment/${a.id}" style="max-width:100%;border:1px solid #ddd">` : ""}`).join("")}</body>`, "text/html");
    }
    const att = /^\/attachment\/(\d+)$/.exec(u.pathname);
    if (req.method === "GET" && att) {
      const a = issues.flatMap((i) => i.attachments).find((x) => x.id === att[1]);
      return a ? send(200, a.data, a.mimeType) : send(404, "not found", "text/plain");
    }

    // ---- REST API v3 (Basic auth) ----
    if (!u.pathname.startsWith("/rest/api/3/")) return err(404, ["Not found"]);
    const auth = req.headers.authorization ?? "";
    const ok = auth.startsWith("Basic ") && Buffer.from(auth.slice(6), "base64").toString() === `${email}:${token}`;
    if (!ok) return err(401, ["Client must be authenticated to access this resource."]);
    if (req.method === "GET" && u.pathname === "/rest/api/3/myself") return send(200, { accountId: "mock-1", emailAddress: email, displayName: "QA Bot (mock)" });
    const proj = /^\/rest\/api\/3\/project\/([A-Z][A-Z0-9]*)$/.exec(u.pathname);
    if (req.method === "GET" && proj) return projects[proj[1]] ? send(200, { key: proj[1], name: `${proj[1]} project`, issueTypes: projects[proj[1]].map((n) => ({ name: n })) }) : err(404, [`No project could be found with key '${proj[1]}'.`]);
    if (req.method === "POST" && u.pathname === "/rest/api/3/issue") {
      let f: MockIssue["fields"];
      try { f = JSON.parse(body.toString()).fields; } catch { return err(400, ["Invalid JSON"]); }
      const errors: Record<string, string> = {};
      if (!f?.project?.key || !projects[f.project.key]) errors.project = "valid project is required";
      else if (!projects[f.project.key].includes(f.issuetype?.name)) errors.issuetype = "Specify a valid issue type";
      if (!f?.summary || typeof f.summary !== "string") errors.summary = "You must specify a summary of the issue.";
      else if (f.summary.length > 255) errors.summary = "Summary must be less than 255 characters.";
      if (f?.description && (f.description as { type?: string }).type !== "doc") errors.description = "Operation value must be an Atlassian Document";
      if (Object.keys(errors).length) return err(400, [], errors);
      const n = (counters[f.project.key] = (counters[f.project.key] ?? 0) + 1), id = String(10000 + issues.length + 1), key = `${f.project.key}-${n}`;
      issues.push({ id, key, fields: f, attachments: [], created: new Date().toISOString() });
      return send(201, { id, key, self: `${base}/rest/api/3/issue/${id}` });
    }
    const atts = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\/attachments$/.exec(u.pathname);
    if (req.method === "POST" && atts) {
      if ((req.headers["x-atlassian-token"] ?? "") !== "no-check") return err(403, ["XSRF check failed"]);
      const i = issues.find((x) => x.key === atts[1] || x.id === atts[1]); if (!i) return err(404, ["Issue does not exist"]);
      const boundary = /boundary=([^;]+)/.exec(req.headers["content-type"] ?? "")?.[1];
      if (!boundary) return err(400, ["multipart/form-data required"]);
      const files = parseMultipart(body, boundary).filter((p) => p.name === "file" && p.filename);
      if (!files.length) return err(400, ["No file attached"]);
      const added = files.map((p) => ({ id: String(crypto.randomInt(100000, 999999)), filename: p.filename!, mimeType: p.type, size: p.data.length, data: Buffer.from(p.data) }));
      i.attachments.push(...added);
      return send(200, added.map((a) => ({ id: a.id, filename: a.filename, mimeType: a.mimeType, size: a.size, content: `${base}/attachment/${a.id}` })));
    }
    const get = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)$/.exec(u.pathname);
    if (req.method === "GET" && get) {
      const i = issues.find((x) => x.key === get[1] || x.id === get[1]);
      return i ? send(200, { id: i.id, key: i.key, fields: { ...i.fields, attachment: i.attachments.map(({ data: _d, ...a }) => a) } }) : err(404, ["Issue does not exist"]);
    }
    err(404, ["Not found"]);
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url: base, email, token, issues, calls, close: () => new Promise<void>((r) => server.close(() => r())) };
}
