import type { Request, Response, NextFunction } from "express";
import { db, audit } from "@qa/data/db.ts";
import { cookie, hashPassword, newId, newToken, parseCookies, passwordProblem, sha256, verifyPassword } from "@qa/core/security.ts";

export type Role = "owner" | "admin" | "member";
export interface AuthUser { id: string; email: string; name: string; workspaceId: string; role: Role; mustChangePassword: boolean; sso: boolean }
declare global { namespace Express { interface Request { user?: AuthUser } } }

export const SESSION_COOKIE = "qa_session";
const SESSION_TTL_S = 12 * 3600;
export const appOrigin = () => (process.env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
const secureCookies = () => appOrigin().startsWith("https://");
const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
export const atLeast = (r: Role, min: Role) => RANK[r] >= RANK[min];
export const normEmail = (e: unknown) => String(e ?? "").trim().toLowerCase();
export const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;

// ---------------- sessions ----------------
export async function startSession(res: Response, userId: string, workspaceId: string | null) {
  const token = newToken();
  await db().query("INSERT INTO app_auth_sessions(token_hash, user_id, workspace_id, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))", [sha256(token), userId, workspaceId, SESSION_TTL_S]);
  res.append("Set-Cookie", cookie(SESSION_COOKIE, token, { maxAgeS: SESSION_TTL_S, secure: secureCookies() }));
}
export async function endSession(req: Request, res: Response) {
  const t = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (t) await db().query("DELETE FROM app_auth_sessions WHERE token_hash=$1", [sha256(t)]);
  res.append("Set-Cookie", cookie(SESSION_COOKIE, "", { maxAgeS: 0, secure: secureCookies() }));
}
/** First workspace of the user (used when a session has none). */
async function defaultWorkspace(userId: string): Promise<string | null> {
  const r = await db().query("SELECT workspace_id FROM app_memberships WHERE user_id=$1 ORDER BY workspace_id LIMIT 1", [userId]);
  return r.rows[0]?.workspace_id ?? null;
}
export async function loadUser(req: Request): Promise<AuthUser | undefined> {
  const t = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!t) return undefined;
  const r = await db().query(
    `SELECT s.token_hash, s.workspace_id, u.id, u.email, u.name, u.must_change_password, u.sso_subject, u.active
       FROM app_auth_sessions s JOIN app_users u ON u.id = s.user_id
      WHERE s.token_hash=$1 AND s.expires_at > now()`, [sha256(t)]);
  const row = r.rows[0];
  if (!row || !row.active) return undefined;
  let ws: string | null = row.workspace_id;
  let m = ws ? await db().query("SELECT role FROM app_memberships WHERE user_id=$1 AND workspace_id=$2", [row.id, ws]) : undefined;
  if (!m?.rows[0]) { ws = await defaultWorkspace(row.id); m = ws ? await db().query("SELECT role FROM app_memberships WHERE user_id=$1 AND workspace_id=$2", [row.id, ws]) : undefined; }
  if (!ws || !m?.rows[0]) return undefined;
  return { id: row.id, email: row.email, name: row.name, workspaceId: ws, role: m.rows[0].role, mustChangePassword: row.must_change_password, sso: !!row.sso_subject };
}

// ---------------- middleware ----------------
/** CSRF defence for cookie auth: unsafe methods need our custom header (forces a CORS preflight cross-site) and, when sent, a matching Origin. */
export function csrf(req: Request, res: Response, next: NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.header("origin");
  if (origin && origin !== appOrigin()) return res.status(403).json({ error: "origin not allowed" });
  if (req.header("x-qa-csrf") !== "1") return res.status(403).json({ error: "missing x-qa-csrf header" });
  next();
}
export function requireUser(min: Role = "member", allowPasswordChange = false) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const u = await loadUser(req);
    if (!u) return res.status(401).json({ error: "sign in required" });
    if (u.mustChangePassword && !allowPasswordChange) return res.status(403).json({ error: "password change required", code: "must_change_password" });
    if (!atLeast(u.role, min)) return res.status(403).json({ error: `requires ${min} role` });
    req.user = u;
    next();
  };
}

// ---------------- login throttling (per email + ip) ----------------
const failures = new Map<string, { n: number; until: number }>();
export function throttled(key: string): boolean { const f = failures.get(key); return !!f && f.n >= 8 && f.until > Date.now(); }
export function noteFailure(key: string) { const f = failures.get(key); const now = Date.now(); failures.set(key, f && f.until > now ? { n: f.n + 1, until: now + 15 * 60_000 } : { n: 1, until: now + 15 * 60_000 }); }
export const clearFailures = (key: string) => failures.delete(key);

// ---------------- account operations ----------------
export async function userCount(): Promise<number> { return Number((await db().query("SELECT count(*) FROM app_users")).rows[0].count); }

/** Creates the very first account (owner) and its workspace. Refused once any user exists. */
export async function bootstrap(email: string, name: string, password: string, workspace: string) {
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    await c.query("LOCK TABLE app_users IN EXCLUSIVE MODE");
    if (Number((await c.query("SELECT count(*) FROM app_users")).rows[0].count) > 0) throw Object.assign(new Error("already set up"), { status: 409 });
    const uid = newId("usr"), wid = newId("ws");
    await c.query("INSERT INTO app_users(id,email,name,password_hash) VALUES ($1,$2,$3,$4)", [uid, email, name, hashPassword(password)]);
    await c.query("INSERT INTO app_workspaces(id,name) VALUES ($1,$2)", [wid, workspace]);
    await c.query("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,'owner')", [uid, wid]);
    await c.query("COMMIT");
    await audit(wid, uid, "bootstrap", { email });
    return { uid, wid };
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}
export async function passwordLogin(email: string, password: string) {
  const r = await db().query("SELECT id, password_hash, active FROM app_users WHERE email=$1", [email]);
  const row = r.rows[0];
  // Hash anyway on unknown users so timing does not reveal which emails exist.
  const ok = verifyPassword(password, row?.password_hash ?? "scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  return ok && row?.active ? (row.id as string) : undefined;
}
export async function changePassword(userId: string, current: string | undefined, next: string, sso: boolean) {
  const p = passwordProblem(next);
  if (p) throw Object.assign(new Error(p), { status: 400 });
  const r = await db().query("SELECT password_hash FROM app_users WHERE id=$1", [userId]);
  if (r.rows[0]?.password_hash && !verifyPassword(current ?? "", r.rows[0].password_hash)) throw Object.assign(new Error("current password is wrong"), { status: 400 });
  if (!r.rows[0]?.password_hash && !sso) throw Object.assign(new Error("no password set"), { status: 400 });
  await db().query("UPDATE app_users SET password_hash=$2, must_change_password=false WHERE id=$1", [userId, hashPassword(next)]);
  await db().query("DELETE FROM app_auth_sessions WHERE user_id=$1", [userId]); // sign out everywhere
}
/** Admin invites a teammate. Either a temporary password (must be changed at first sign-in) or SSO-only. */
export async function invite(by: AuthUser, email: string, name: string, role: Role, tempPassword?: string) {
  if (role === "owner" && by.role !== "owner") throw Object.assign(new Error("only an owner can add owners"), { status: 403 });
  if (tempPassword) { const p = passwordProblem(tempPassword); if (p) throw Object.assign(new Error(p), { status: 400 }); }
  const existing = await db().query("SELECT id FROM app_users WHERE email=$1", [email]);
  let uid = existing.rows[0]?.id as string | undefined;
  if (!uid) {
    uid = newId("usr");
    await db().query("INSERT INTO app_users(id,email,name,password_hash,must_change_password) VALUES ($1,$2,$3,$4,$5)", [uid, email, name, tempPassword ? hashPassword(tempPassword) : null, !!tempPassword]);
  }
  const m = await db().query("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING role", [uid, by.workspaceId, role]);
  if (!m.rowCount) throw Object.assign(new Error("already a member of this workspace"), { status: 409 });
  await audit(by.workspaceId, by.id, "member.invite", { email, role, sso_only: !tempPassword });
  return uid;
}
export async function members(workspaceId: string) {
  return (await db().query(
    `SELECT u.id, u.email, u.name, m.role, u.active, (u.sso_subject IS NOT NULL) AS sso, (u.password_hash IS NOT NULL) AS has_password
       FROM app_memberships m JOIN app_users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY u.email`, [workspaceId])).rows;
}
export async function setRole(by: AuthUser, userId: string, role: Role) {
  const cur = (await db().query("SELECT role FROM app_memberships WHERE user_id=$1 AND workspace_id=$2", [userId, by.workspaceId])).rows[0];
  if (!cur) throw Object.assign(new Error("not a member"), { status: 404 });
  if ((cur.role === "owner" || role === "owner") && by.role !== "owner") throw Object.assign(new Error("only an owner can change owners"), { status: 403 });
  if (cur.role === "owner" && role !== "owner") await assertAnotherOwner(by.workspaceId, userId);
  await db().query("UPDATE app_memberships SET role=$3 WHERE user_id=$1 AND workspace_id=$2", [userId, by.workspaceId, role]);
  await audit(by.workspaceId, by.id, "member.role", { userId, role });
}
export async function removeMember(by: AuthUser, userId: string) {
  const cur = (await db().query("SELECT role FROM app_memberships WHERE user_id=$1 AND workspace_id=$2", [userId, by.workspaceId])).rows[0];
  if (!cur) throw Object.assign(new Error("not a member"), { status: 404 });
  if (cur.role === "owner") { if (by.role !== "owner") throw Object.assign(new Error("only an owner can remove owners"), { status: 403 }); await assertAnotherOwner(by.workspaceId, userId); }
  await db().query("DELETE FROM app_memberships WHERE user_id=$1 AND workspace_id=$2", [userId, by.workspaceId]);
  await db().query("DELETE FROM app_auth_sessions WHERE user_id=$1 AND workspace_id=$2", [userId, by.workspaceId]);
  await audit(by.workspaceId, by.id, "member.remove", { userId });
}
async function assertAnotherOwner(ws: string, leaving: string) {
  const n = Number((await db().query("SELECT count(*) FROM app_memberships WHERE workspace_id=$1 AND role='owner' AND user_id<>$2", [ws, leaving])).rows[0].count);
  if (n === 0) throw Object.assign(new Error("a workspace needs at least one owner"), { status: 409 });
}
export async function workspacesOf(userId: string) {
  return (await db().query("SELECT w.id, w.name, m.role FROM app_memberships m JOIN app_workspaces w ON w.id=m.workspace_id WHERE m.user_id=$1 ORDER BY w.name", [userId])).rows;
}
export async function createWorkspace(userId: string, name: string) {
  const wid = newId("ws");
  await db().query("INSERT INTO app_workspaces(id,name) VALUES ($1,$2)", [wid, name]);
  await db().query("INSERT INTO app_memberships(user_id,workspace_id,role) VALUES ($1,$2,'owner')", [userId, wid]);
  await audit(wid, userId, "workspace.create", { name });
  return wid;
}
export async function switchWorkspace(req: Request, userId: string, wid: string) {
  const ok = (await db().query("SELECT 1 FROM app_memberships WHERE user_id=$1 AND workspace_id=$2", [userId, wid])).rowCount;
  if (!ok) throw Object.assign(new Error("not a member of that workspace"), { status: 403 });
  const t = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  await db().query("UPDATE app_auth_sessions SET workspace_id=$2 WHERE token_hash=$1", [sha256(t ?? ""), wid]);
}
