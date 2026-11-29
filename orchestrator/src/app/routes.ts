import express, { type Request, type Response, type NextFunction } from "express";
import * as A from "./auth.ts";
import { ssoCallback, ssoEnabled, ssoLabel, ssoStartUrl } from "./oidc.ts";
import { deleteSecret, listVault, putSecret } from "./vault.ts";
import * as I from "./intake.ts";
import { audit, db } from "./db.ts";
import { passwordProblem } from "./security.ts";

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
  r.post("/sessions/:id/messages", A.requireUser(), h(async (req, res) => res.json(await I.say(req.user!, String(req.params.id), String(req.body?.text ?? "")))));
  r.post("/sessions/:id/start", A.requireUser(), h(async (req, res) => res.json(await I.start(req.user!, String(req.params.id)))));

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
