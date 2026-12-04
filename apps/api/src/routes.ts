import express, { type Request, type Response, type NextFunction } from "express";
import * as A from "./auth.ts";
import { ssoCallback, ssoEnabled, ssoLabel, ssoStartUrl } from "./oidc.ts";
import { deleteSecret, listVault, putSecret } from "@qa/data/vault.ts";
import * as I from "./intake.ts";
import * as J from "@qa/reports/jira.ts";
import * as P from "@qa/reports/pdf.ts";
import { audit, db } from "@qa/data/db.ts";
import { passwordProblem } from "@qa/core/security.ts";
import fs from "node:fs";
import path from "node:path";
import { liveBus, type LiveEvent } from "@qa/data/bus.ts";
import { runsDir, workspaceProfile } from "@qa/data/runs.ts";
import { PROFILES } from "@qa/core/profiles.ts";
import { cancelReply, MAX_UPLOAD_BYTES, saveUpload, uploadPath, warmModel } from "./assist.ts";

type H = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: H) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
const ROLES: A.Role[] = ["owner", "admin", "member"];
const role = (v: unknown): A.Role => { if (!ROLES.includes(v as A.Role)) throw bad("role must be owner, admin or member"); return v as A.Role; };
const throttleKey = (req: Request, email: string) => `${req.ip}|${email}`;

/** Web-app API, mounted at /api. Cookie sessions; every state-changing call goes through the CSRF check. */
export function appRouter(): express.Router {
  const r = express.Router();
  r.use(A.csrf);

  // ---------- auth ----------
  r.get("/auth/status", h(async (req, res) => {
    const u = await A.loadUser(req);
    res.json({ setupNeeded: (await A.userCount()) === 0, sso: ssoEnabled() ? { label: ssoLabel() } : null, signedIn: !!u });
  }));
  r.post("/auth/bootstrap", h(async (req, res) => {
    const email = A.normEmail(req.body?.email), name = str(req.body?.name), ws = str(req.body?.workspace) || "My workspace", pw = String(req.body?.password ?? "");
    if (!A.validEmail(email) || !name) throw bad("email and name are required");
    const p = passwordProblem(pw); if (p) throw bad(p);
    const { uid, wid } = await A.bootstrap(email, name, pw, ws);
    await A.startSession(res, uid, wid);
    res.status(201).json({ ok: true });
  }));
  r.post("/auth/login", h(async (req, res) => {
    const email = A.normEmail(req.body?.email), key = throttleKey(req, email);
    if (A.throttled(key)) return res.status(429).json({ error: "Too many attempts. Wait 15 minutes." });
    const uid = await A.passwordLogin(email, String(req.body?.password ?? ""));
    if (!uid) { A.noteFailure(key); await audit(null, null, "login.fail", { email }); return res.status(401).json({ error: "Email or password is wrong" }); }
    A.clearFailures(key);
    await A.startSession(res, uid, null);
    await audit(null, uid, "login", { method: "password" });
    res.json({ ok: true });
  }));
  r.post("/auth/logout", h(async (req, res) => { await A.endSession(req, res); res.json({ ok: true }); }));
  r.get("/auth/sso/start", h(async (_req, res) => {
    if (!ssoEnabled()) return res.status(404).json({ error: "SSO is not configured" });
    res.redirect(302, await ssoStartUrl());
  }));
  r.get("/auth/sso/callback", h(async (req, res) => {
    const fail = (m: string) => res.redirect(302, `${A.appOrigin()}/login?error=${encodeURIComponent(m)}`);
    if (req.query.error) return fail(str(req.query.error_description ?? req.query.error));
    try {
      const uid = await ssoCallback(str(req.query.code, 2000), str(req.query.state, 200));
      await A.startSession(res, uid, null);
      await audit(null, uid, "login", { method: "sso" });
      res.redirect(302, `${A.appOrigin()}/`);
    } catch (e) { fail((e as Error).message); }
  }));
  r.post("/auth/password", A.requireUser("member", true), h(async (req, res) => {
    await A.changePassword(req.user!.id, req.body?.current, String(req.body?.next ?? ""), req.user!.sso);
    await A.startSession(res, req.user!.id, req.user!.workspaceId);
    await audit(req.user!.workspaceId, req.user!.id, "password.change");
    res.json({ ok: true });
  }));
  r.get("/me", A.requireUser("member", true), h(async (req, res) => {
    const u = req.user!;
    res.json({ user: { id: u.id, email: u.email, name: u.name, role: u.role, mustChangePassword: u.mustChangePassword, sso: u.sso }, workspaceId: u.workspaceId, workspaces: await A.workspacesOf(u.id) });
  }));

  // ---------- workspaces & members ----------
  r.post("/workspaces", A.requireUser(), h(async (req, res) => {
    const name = str(req.body?.name, 80); if (!name) throw bad("name is required");
    const wid = await A.createWorkspace(req.user!.id, name);
    await A.switchWorkspace(req, req.user!.id, wid);
    res.status(201).json({ id: wid });
  }));
  r.post("/workspaces/:id/switch", A.requireUser(), h(async (req, res) => { await A.switchWorkspace(req, req.user!.id, String(req.params.id)); res.json({ ok: true }); }));
  r.get("/members", A.requireUser(), h(async (req, res) => res.json(await A.members(req.user!.workspaceId))));
  r.post("/members", A.requireUser("admin"), h(async (req, res) => {
    const email = A.normEmail(req.body?.email), name = str(req.body?.name) || email;
    if (!A.validEmail(email)) throw bad("valid email required");
    const temp = req.body?.tempPassword ? String(req.body.tempPassword) : undefined;
    res.status(201).json({ id: await A.invite(req.user!, email, name, role(req.body?.role ?? "member"), temp) });
  }));
  r.patch("/members/:id", A.requireUser("admin"), h(async (req, res) => { await A.setRole(req.user!, String(req.params.id), role(req.body?.role)); res.json({ ok: true }); }));
  r.delete("/members/:id", A.requireUser("admin"), h(async (req, res) => { await A.removeMember(req.user!, String(req.params.id)); res.json({ ok: true }); }));

  // ---------- vault ----------
  r.get("/vault", A.requireUser(), h(async (req, res) => res.json(await listVault(req.user!.workspaceId))));
  r.post("/vault", A.requireUser(), h(async (req, res) => res.status(201).json(await putSecret(req.user!, str(req.body?.name, 64), str(req.body?.kind, 20), String(req.body?.value ?? "")))));
  r.delete("/vault/:id", A.requireUser(), h(async (req, res) => { await deleteSecret(req.user!, String(req.params.id)); res.json({ ok: true }); }));

  // ---------- test sessions (intake) ----------
  r.get("/sessions", A.requireUser(), h(async (req, res) => res.json(await I.listSessions(req.user!.workspaceId))));
  r.post("/sessions", A.requireUser(), h(async (req, res) => res.status(201).json(await I.createSession(req.user!, str(req.body?.url, 2000)))));
  r.get("/sessions/:id", A.requireUser(), h(async (req, res) => res.json(await I.getSession(req.user!, String(req.params.id)))));
  r.post("/sessions/:id/answers", A.requireUser(), h(async (req, res) => res.json(await I.answer(req.user!, String(req.params.id), req.body?.answers ?? {}))));
  r.post("/sessions/:id/messages", A.requireUser(), h(async (req, res) => res.json(await I.say(req.user!, String(req.params.id), String(req.body?.text ?? ""), req.body?.attachments, req.body?.inputs))));
  r.post("/sessions/:id/messages/:mid/cancel", A.requireUser(), h(async (req, res) => {
    const sid = String(req.params.id), mid = Number(req.params.mid); await I.getSession(req.user!, sid); // workspace check
    const own = (await db().query("SELECT 1 FROM app_messages WHERE id=$1 AND session_id=$2", [mid, sid])).rowCount;
    if (!own) return res.status(404).json({ error: "message not found" });
    res.json({ stopped: cancelReply(mid) });
  }));
  r.post("/ai/warm", A.requireUser(), h(async (_req, res) => res.json({ warming: warmModel() })));
  // Images for chat messages: raw body (PNG / JPEG, checked by content), stored per session outside the run folder.
  r.post("/sessions/:id/uploads", A.requireUser(), express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }), h(async (req, res) => {
    const sid = String(req.params.id); await I.getSession(req.user!, sid);
    const name = (() => { try { return decodeURIComponent(String(req.header("x-file-name") ?? "")); } catch { return ""; } })();
    const a = saveUpload(sid, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name);
    await audit(req.user!.workspaceId, req.user!.id, "session.upload", { sid, id: a.id, size: a.size });
    res.status(201).json(a);
  }));
  r.get("/sessions/:id/uploads/:file", A.requireUser(), h(async (req, res) => {
    const sid = String(req.params.id); await I.getSession(req.user!, sid);
    const f = uploadPath(sid, String(req.params.file)); if (!f) return res.status(404).json({ error: "not found" });
    res.setHeader("x-content-type-options", "nosniff"); res.setHeader("cache-control", "private, max-age=3600");
    res.type(f.endsWith(".png") ? "png" : "jpeg").sendFile(f);
  }));
  // Execution history: run stage timings and AI reply timings, newest first, for comparing requests.
  r.get("/performance", A.requireUser(), h(async (req, res) => {
    const ws = req.user!.workspaceId;
    const runs = (await db().query(`SELECT id, target_url, state, created_at, run->>'outcome' AS outcome, (run->>'durationMs')::bigint AS duration_ms, run->'timing' AS timing, (run->'agent'->>'calls')::int AS ai_calls
      FROM app_test_sessions WHERE workspace_id=$1 AND run IS NOT NULL ORDER BY created_at DESC LIMIT 30`, [ws])).rows;
    const replies = (await db().query(`SELECT m.id, m.session_id, s.target_url, m.created_at, m.body->'timing' AS timing, m.body->>'model' AS model, (m.body->>'cancelled')::boolean AS cancelled, m.body->>'error' AS error
      FROM app_messages m JOIN app_test_sessions s ON s.id=m.session_id WHERE s.workspace_id=$1 AND m.role='ai' AND m.body ? 'timing' AND NOT COALESCE((m.body->>'pending')::boolean, false) ORDER BY m.id DESC LIMIT 50`, [ws])).rows;
    res.json({ runs, replies });
  }));
  r.post("/sessions/:id/start", A.requireUser(), h(async (req, res) => res.json(await I.start(req.user!, String(req.params.id)))));

  r.post("/sessions/:id/cancel", A.requireUser(), h(async (req, res) => res.json(await I.cancel(req.user!, String(req.params.id)))));

  // ---------- live run: stream, network log, HAR, screenshots ----------
  const runDir = async (req: Request) => { await I.getSession(req.user!, String(req.params.id)); return path.join(runsDir(), String(req.params.id)); }; // getSession enforces the workspace
  /** Final JSON when the run is over; while it runs, the append-only .jsonl the runner writes as it goes. */
  const readJson = (f: string, dflt: unknown) => {
    try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { /* not finished yet */ }
    try { return fs.readFileSync(f.replace(/\.json$/, ".jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return dflt; }
  };
  r.get("/sessions/:id/stream", A.requireUser(), h(async (req, res) => {
    const sid = String(req.params.id), s = await I.getSession(req.user!, sid), dir = path.join(runsDir(), sid);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    const send = (e: LiveEvent | { type: string; [k: string]: unknown }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    const live = ["queued", "running"].includes(s.state);
    // Subscribe first so nothing is lost between the snapshot and live events (the client de-duplicates by request id).
    const unsub = await liveBus().subscribe(sid, (e) => send(e));
    send({ type: "snapshot", state: s.state, network: readJson(path.join(dir, "network.json"), []), defects: readJson(path.join(dir, "defects.json"), []), live });
    const frame = await liveBus().lastFrame(sid); if (frame && live) send({ type: "frame", data: frame });
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.on("close", () => { clearInterval(ping); unsub(); });
  }));
  r.get("/sessions/:id/network", A.requireUser(), h(async (req, res) => res.json(readJson(path.join(await runDir(req), "network.json"), []))));
  r.get("/sessions/:id/defects", A.requireUser(), h(async (req, res) => res.json(readJson(path.join(await runDir(req), "defects.json"), []))));
  r.get("/sessions/:id/har", A.requireUser(), h(async (req, res) => {
    const f = path.join(await runDir(req), "network.har");
    if (!fs.existsSync(f)) return res.status(404).json({ error: "no HAR for this session yet" });
    res.setHeader("content-disposition", `attachment; filename="${String(req.params.id)}.har"`);
    res.type("application/json").sendFile(f);
  }));
  r.get("/sessions/:id/files/:name", A.requireUser(), h(async (req, res) => {
    const name = String(req.params.name);
    if (!/^(final\.png|D\d{1,3}(-console|-network)?\.png|trace\.zip|console\.log)$/.test(name)) return res.status(400).json({ error: "bad file name" });
    const f = path.join(await runDir(req), /^D\d/.test(name) ? "shots" : "", name);
    if (!fs.existsSync(f)) return res.status(404).json({ error: "not found" });
    res.setHeader("cache-control", "private, max-age=300");
    if (name === "trace.zip") res.setHeader("content-disposition", `attachment; filename="${String(req.params.id)}-trace.zip"`);
    res.type(name.endsWith(".png") ? "png" : name.endsWith(".zip") ? "application/zip" : "text/plain").sendFile(f);
  }));

  // ---------- Jira: settings, drafts, push, exported log ----------
  r.get("/settings/jira", A.requireUser(), h(async (req, res) => res.json(await J.getJiraSettings(req.user!.workspaceId))));
  r.put("/settings/jira", A.requireUser("admin"), h(async (req, res) => res.json(await J.saveJiraSettings(req.user!, req.body ?? {}))));
  r.post("/settings/jira/test", A.requireUser("admin"), h(async (req, res) => res.json(await J.testJira(req.user!.workspaceId))));
  r.get("/sessions/:id/drafts", A.requireUser(), h(async (req, res) => { await I.getSession(req.user!, String(req.params.id)); res.json(await J.listDrafts(req.user!.workspaceId, String(req.params.id))); }));
  r.post("/sessions/:id/drafts", A.requireUser(), h(async (req, res) => { await I.getSession(req.user!, String(req.params.id)); res.json(await J.createDrafts(req.user!.workspaceId, String(req.params.id))); }));
  r.patch("/drafts/:id", A.requireUser(), h(async (req, res) => res.json(await J.updateDraft(req.user!, String(req.params.id), req.body ?? {}))));
  /** A failed file send answers with a clear error instead of dropping the connection (when nothing was sent yet). */
  const sendFailed = (res: Response) => (e?: Error) => { if (e && !res.headersSent) res.status(500).json({ error: `could not send the PDF: ${e.message}` }); else if (e) res.end(); };
  // PDF reports (same QA Issue Report format): one defect, or the whole run with a cover page
  r.get("/drafts/:id/pdf", A.requireUser(), h(async (req, res) => { const { file, name } = await P.draftPdf(req.user!, String(req.params.id)); res.setHeader("content-disposition", `${req.query.inline ? "inline" : "attachment"}; filename="${name}"`); res.type("application/pdf").sendFile(file, sendFailed(res)); }));
  r.get("/sessions/:id/report.pdf", A.requireUser(), h(async (req, res) => { const { file, name } = await P.runPdf(req.user!, String(req.params.id)); res.setHeader("content-disposition", `${req.query.inline ? "inline" : "attachment"}; filename="${name}"`); res.type("application/pdf").sendFile(file, sendFailed(res)); }));
  r.post("/drafts/:id/ai", A.requireUser(), h(async (req, res) => res.json(await J.aiAnalyseDraft(req.user!, String(req.params.id)))));
  r.post("/drafts/:id/push", A.requireUser(), h(async (req, res) => res.json(await J.pushDraft(req.user!, String(req.params.id)))));
  r.get("/exports", A.requireUser(), h(async (req, res) => res.json(await J.exportsLog(req.user!.workspaceId))));

  // ---------- workspace settings ----------
  r.get("/settings/browser", A.requireUser(), h(async (req, res) => res.json({ profile: (await workspaceProfile(req.user!.workspaceId)).name, profiles: PROFILES })));
  r.put("/settings/browser", A.requireUser("admin"), h(async (req, res) => {
    const name = str(req.body?.profile, 20); if (!PROFILES.some((p) => p.name === name)) throw bad("unknown profile");
    await db().query("INSERT INTO app_settings(workspace_id,key,value) VALUES ($1,'browserProfile',$2) ON CONFLICT (workspace_id,key) DO UPDATE SET value=EXCLUDED.value", [req.user!.workspaceId, JSON.stringify(name)]);
    await audit(req.user!.workspaceId, req.user!.id, "settings.browser", { profile: name });
    res.json({ profile: name });
  }));

  // ---------- audit (admins) ----------
  r.get("/audit", A.requireUser("admin"), h(async (req, res) => {
    res.json((await db().query("SELECT action, detail, at, user_id FROM app_audit WHERE workspace_id=$1 ORDER BY id DESC LIMIT 200", [req.user!.workspaceId])).rows);
  }));

  r.use((e: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status === 500) console.error("[api]", e);
    res.status(status).json({ error: status === 500 ? "internal error" : e.message });
  });
  return r;
}
