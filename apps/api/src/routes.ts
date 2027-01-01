import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest, HTTPMethods, onRequestAsyncHookHandler } from "fastify";
import { ensureRunDir } from "@qa/data/evidence.ts";
import * as A from "./auth.ts";
import { ssoCallback, ssoEnabled, ssoLabel, ssoStartUrl } from "./oidc.ts";
import { deleteSecret, listVault, putSecret, revealForRun } from "@qa/data/vault.ts";
import { dataIntegrity } from "@qa/runner/db/postgres.ts";
import * as I from "./intake.ts";
import * as R from "@qa/data/runstore.ts";
import * as S from "@qa/data/allowlist.ts";
import * as M from "@qa/data/schedules.ts";
import * as G from "@qa/data/grid-settings.ts";
import { gridTier } from "@qa/runner/grid-run.ts";
import { approveRun } from "@qa/runner/visual-baseline.ts";
import { mailOn, sendMail } from "@qa/data/mail.ts";
import { overLimit } from "@qa/data/ratelimit.ts";
import { resetPassword, sendReset } from "./reset.ts";
import { defectEvidence } from "@qa/data/defect-evidence.ts";
import * as J from "@qa/reports/jira.ts";
import * as P from "@qa/reports/pdf.ts";
import { audit, db } from "@qa/data/db.ts";
import { passwordProblem, sha256 } from "@qa/core/security.ts";
import { once as onceOnly } from "@qa/data/idempotency.ts";
import { pageSize } from "@qa/data/page.ts";
import fs from "node:fs";
import path from "node:path";
import { liveBus, type BusEvent } from "@qa/data/bus.ts";
import * as R2 from "@qa/data/live.ts";
import { parseEventId } from "@qa/data/live.ts";
import { runsDir, workspaceProfile } from "@qa/data/runs.ts";
import * as REG from "@qa/data/registry.ts";
import { PROFILES } from "@qa/core/profiles.ts";
import { cancelReply, MAX_UPLOAD_BYTES, saveUpload, uploadPath, warmModel } from "./assist.ts";
import { errorHandler, jsonBodies, sendFile } from "./http.ts";
import { openKnowledge, type KnowledgeStore } from "@qa/data/knowledge.ts";
import { INTENTS } from "@qa/runner/explore/classify.ts";

let knowledge: Promise<KnowledgeStore> | undefined; // opened on first use (the web app's Postgres)

// eslint-disable-next-line @typescript-eslint/no-explicit-any
interface G { Params: Record<string, string>; Querystring: Record<string, string | undefined>; Body: Record<string, any> | undefined }
type Req = FastifyRequest<G>;
type Fn = (req: Req, reply: FastifyReply) => Promise<unknown>;
type Opts = { onRequest?: onRequestAsyncHookHandler | onRequestAsyncHookHandler[]; schema?: { body: object } };

const bad = (m: string) => Object.assign(new Error(m), { status: 400 });
const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
const ROLES: A.Role[] = ["owner", "admin", "member"];
const role = (v: unknown): A.Role => { if (!ROLES.includes(v as A.Role)) throw bad("role must be owner, admin or member"); return v as A.Role; };
const throttleKey = (req: Req, email: string) => `${req.ip}|${email}`;
/** Signed-in user with at least `min` role (checked before the body is read). */
const auth = (min: A.Role = "member", allowPasswordChange = false): Opts => ({ onRequest: A.requireUser(min, allowPasswordChange) as onRequestAsyncHookHandler });
/** `base` (or no sign-in, when undefined) plus a limit: at most `n` of these requests per `windowS` seconds and user (or address). */
const MIN = 60, limited = (name: string, n: number, windowS: number, base: Opts = auth()): Opts => ({ ...base, onRequest: [base.onRequest ?? [], A.rate(name, n, windowS) as onRequestAsyncHookHandler].flat() });
/**
 * Body schema: field types only (strings stay strings, objects stay objects), checked by Fastify before the handler runs.
 * Required fields and their friendly messages ("email and name are required") stay in the handlers.
 */
const TEXT = { type: "string", maxLength: 100_000 }, OBJ = { type: "object" };
const body = (props: Record<string, object> = {}): Opts => ({ schema: { body: { type: "object", properties: props } } });
const text = (...names: string[]) => body(Object.fromEntries(names.map((n) => [n, TEXT])));
/** Runs a request's work once per Idempotency-Key header (none sent: every time). `load` answers a repeat. */
const once = <T extends { id: string }>(req: Req, work: () => Promise<T>, load: (id: string) => Promise<T>) => {
  const h = req.headers["idempotency-key"];
  return onceOnly({ userId: req.user!.id, key: h === undefined ? undefined : String(h), request: [req.method, req.url.split("?")[0], req.user!.workspaceId, req.body ?? null], work, ref: (r) => r.id, load });
};
/** Sets the status and returns the value, for `return created(reply, x)`. */
const status = <T>(reply: FastifyReply, code: number, value: T) => { reply.code(code); return value; };

/** get/post/... with an optional auth hook; a handler's return value is the JSON response unless it already replied. */
function router(app: FastifyInstance) {
  const add = (method: HTTPMethods) => (url: string, a: Fn | Opts, b?: Fn) => {
    const fn = (b ?? a) as Fn, opts = b ? (a as Opts) : {};
    app.route<G>({ method, url, ...opts, handler: async (req, reply) => {
      const out = await fn(req, reply);
      if (out === reply || reply.sent) return reply;
      return out === null || out === undefined ? reply.type("application/json; charset=utf-8").send("null") : reply.send(out);
    } });
  };
  return { get: add("GET"), post: add("POST"), put: add("PUT"), patch: add("PATCH"), delete: add("DELETE") };
}

/** Web-app API, registered with prefix /api. Cookie sessions; every state-changing call goes through the CSRF check. */
export const appRoutes: FastifyPluginAsync = async (app) => {
  app.setErrorHandler(errorHandler);
  jsonBodies(app);
  app.addHook("onRequest", A.csrf);
  app.addHook("onRequest", A.rate("all", 1500, 60)); // per address, before anything is looked up; pages with many screenshots stay well below
  // A POST / PUT / PATCH sent without a body is validated (and handled) as an empty object.
  app.addHook("preValidation", async (req) => { if (req.body === undefined && ["POST", "PUT", "PATCH"].includes(req.method)) req.body = {}; });
  const r = router(app);

  // ---------- auth ----------
  r.get("/auth/status", async (req) => {
    const u = await A.loadUser(req);
    return { setupNeeded: (await A.userCount()) === 0, sso: ssoEnabled() ? { label: ssoLabel() } : null, signedIn: !!u, signup: A.signupOpen(), reset: mailOn() };
  });
  r.post("/auth/bootstrap", limited("signup", 20, 60 * MIN, text("email", "name", "workspace", "password")), async (req, reply) => {
    const email = A.normEmail(req.body?.email), name = str(req.body?.name), ws = str(req.body?.workspace) || "My workspace", pw = String(req.body?.password ?? "");
    if (!A.validEmail(email) || !name) throw bad("email and name are required");
    const p = passwordProblem(pw); if (p) throw bad(p);
    const { uid, wid } = await A.bootstrap(email, name, pw, ws);
    await A.startSession(reply, uid, wid);
    return status(reply, 201, { ok: true });
  });
  // Self-service sign-up: a new account with its own workspace (owner). The first account still goes through /auth/bootstrap.
  r.post("/auth/signup", limited("signup", 20, 60 * MIN, text("email", "name", "workspace", "password")), async (req, reply) => {
    if (!A.signupOpen()) return reply.code(403).send({ error: "Sign-up is turned off here. Ask a workspace admin to invite you." });
    const email = A.normEmail(req.body?.email), key = throttleKey(req, `signup:${email}`);
    if (await A.throttled(key)) return reply.code(429).send({ error: "Too many attempts. Wait 15 minutes." });
    const name = str(req.body?.name), pw = String(req.body?.password ?? "");
    if (!A.validEmail(email) || !name) throw bad("email and name are required");
    const p = passwordProblem(pw); if (p) throw bad(p);
    if ((await A.userCount()) === 0) return reply.code(409).send({ error: "This installation is not set up yet: create the owner account first." });
    try {
      const { uid, wid } = await A.signup(email, name, pw, str(req.body?.workspace) || `${name.split(" ")[0]}'s workspace`);
      await A.clearFailures(key);
      await A.startSession(reply, uid, wid);
      return status(reply, 201, { ok: true });
    } catch (e) { await A.noteFailure(key); throw e; }
  });
  r.post("/auth/login", limited("login", 60, 15 * MIN, text("email", "password")), async (req, reply) => {
    const email = A.normEmail(req.body?.email), key = throttleKey(req, email);
    if (await A.throttled(key)) return reply.code(429).send({ error: "Too many attempts. Wait 15 minutes." });
    const uid = await A.passwordLogin(email, String(req.body?.password ?? ""));
    if (!uid) { await A.noteFailure(key); await audit(null, null, "login.fail", { email }); return reply.code(401).send({ error: "Email or password is wrong" }); }
    await A.clearFailures(key);
    await A.startSession(reply, uid, null);
    await audit(null, uid, "login", { method: "password" });
    return { ok: true };
  });
  // Forgotten password: the answer is the same, and as quick, whether or not the account exists.
  r.post("/auth/forgot", limited("forgot", 10, 60 * MIN, text("email")), async (req) => {
    const email = A.normEmail(req.body?.email);
    if (!A.validEmail(email)) throw bad("a valid email is required");
    if ((await overLimit(`forgot-to:${sha256(email).slice(0, 24)}`, 3, 60 * MIN)) === undefined) void sendReset(email).catch((e: Error) => console.error("[mail] password reset not sent:", e.message));
    return { ok: true };
  });
  r.post("/auth/reset", limited("reset", 20, 15 * MIN, text("token", "next")), async (req) => { await resetPassword(String(req.body?.token ?? ""), String(req.body?.next ?? "")); return { ok: true }; });
  r.post("/auth/logout", async (req, reply) => { await A.endSession(req, reply); return { ok: true }; });
  r.get("/auth/sso/start", async (_req, reply) => {
    if (!ssoEnabled()) return reply.code(404).send({ error: "SSO is not configured" });
    return reply.redirect(await ssoStartUrl(), 302);
  });
  r.get("/auth/sso/callback", async (req, reply) => {
    const fail = (m: string) => reply.redirect(`${A.appOrigin()}/login?error=${encodeURIComponent(m)}`, 302);
    if (req.query.error) return fail(str(req.query.error_description ?? req.query.error));
    try {
      const uid = await ssoCallback(str(req.query.code, 2000), str(req.query.state, 200));
      await A.startSession(reply, uid, null);
      await audit(null, uid, "login", { method: "sso" });
      return reply.redirect(`${A.appOrigin()}/`, 302);
    } catch (e) { return fail((e as Error).message); }
  });
  r.post("/auth/password", limited("password", 15, 15 * MIN, { ...auth("member", true), ...text("current", "next") }), async (req, reply) => {
    await A.changePassword(req.user!.id, req.body?.current, String(req.body?.next ?? ""), req.user!.sso);
    await A.startSession(reply, req.user!.id, req.user!.workspaceId);
    await audit(req.user!.workspaceId, req.user!.id, "password.change");
    return { ok: true };
  });
  r.get("/me", auth("member", true), async (req) => {
    const u = req.user!;
    return { user: { id: u.id, email: u.email, name: u.name, role: u.role, mustChangePassword: u.mustChangePassword, sso: u.sso }, workspaceId: u.workspaceId, workspaces: await A.workspacesOf(u.id) };
  });

  // ---------- workspaces & members ----------
  r.post("/workspaces", { ...auth(), ...text("name") }, async (req, reply) => {
    const name = str(req.body?.name, 80); if (!name) throw bad("name is required");
    const wid = await A.createWorkspace(req.user!.id, name);
    await A.switchWorkspace(req, req.user!.id, wid);
    return status(reply, 201, { id: wid });
  });
  r.post("/workspaces/:id/switch", auth(), async (req) => { await A.switchWorkspace(req, req.user!.id, req.params.id); return { ok: true }; });
  r.get("/members", auth(), async (req) => A.members(req.user!.workspaceId));
  r.post("/members", limited("invite", 60, 60 * MIN, { ...auth("admin"), ...text("email", "name", "role", "tempPassword") }), async (req, reply) => {
    const email = A.normEmail(req.body?.email), name = str(req.body?.name) || email;
    if (!A.validEmail(email)) throw bad("valid email required");
    const temp = req.body?.tempPassword ? String(req.body.tempPassword) : undefined;
    return status(reply, 201, { id: await A.invite(req.user!, email, name, role(req.body?.role ?? "member"), temp) });
  });
  r.patch("/members/:id", { ...auth("admin"), ...text("role") }, async (req) => { await A.setRole(req.user!, req.params.id, role(req.body?.role)); return { ok: true }; });
  r.delete("/members/:id", auth("admin"), async (req) => { await A.removeMember(req.user!, req.params.id); return { ok: true }; });

  // ---------- vault ----------
  r.get("/vault", auth(), async (req) => listVault(req.user!.workspaceId));
  r.post("/vault", { ...auth(), ...text("name", "kind", "value") }, async (req, reply) => status(reply, 201, await putSecret(req.user!, str(req.body?.name, 64), str(req.body?.kind, 20), String(req.body?.value ?? ""))));
  r.delete("/vault/:id", auth(), async (req) => { await deleteSecret(req.user!, req.params.id); return { ok: true }; });

  // ---------- test sessions (intake) ----------
  r.get("/sessions", auth(), async (req) => req.query.limit === undefined ? I.listSessions(req.user!.workspaceId) : I.pageSessions(req.user!.workspaceId, pageSize(req.query.limit), req.query.cursor));
  r.post("/sessions", limited("session", 40, 10 * MIN, { ...auth(), ...text("url") }), async (req, reply) => status(reply, 201, await once(req, () => I.createSession(req.user!, str(req.body?.url, 2000)), (id) => I.getSession(req.user!, id))));
  r.get("/sessions/:id", auth(), async (req) => I.getSession(req.user!, req.params.id));
  r.post("/sessions/:id/answers", { ...auth(), ...body({ answers: OBJ }) }, async (req) => I.answer(req.user!, req.params.id, req.body?.answers ?? {}));
  r.post("/sessions/:id/messages", limited("message", 40, MIN, { ...auth(), ...body({ text: TEXT, attachments: { type: "array", maxItems: 20 }, inputs: OBJ }) }), async (req) => I.say(req.user!, req.params.id, String(req.body?.text ?? ""), req.body?.attachments, req.body?.inputs));
  r.post("/sessions/:id/messages/:mid/cancel", auth(), async (req, reply) => {
    const sid = req.params.id, mid = Number(req.params.mid); await I.getSession(req.user!, sid); // workspace check
    const own = (await db().query("SELECT 1 FROM app_messages WHERE id=$1 AND session_id=$2", [mid, sid])).rowCount;
    if (!own) return reply.code(404).send({ error: "message not found" });
    return { stopped: cancelReply(mid) };
  });
  r.post("/ai/warm", limited("warm", 30, MIN), async () => ({ warming: warmModel() }));
  // Images for chat messages: raw body of any declared type (PNG / JPEG, checked by content), stored per session outside the run folder.
  await app.register(async (up) => {
    up.removeAllContentTypeParsers();
    up.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body));
    router(up).post("/sessions/:id/uploads", limited("upload", 80, 10 * MIN), async (req, reply) => {
      const sid = req.params.id; await I.getSession(req.user!, sid);
      const name = (() => { try { return decodeURIComponent(String(req.headers["x-file-name"] ?? "")); } catch { return ""; } })();
      const a = saveUpload(sid, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name);
      await audit(req.user!.workspaceId, req.user!.id, "session.upload", { sid, id: a.id, size: a.size });
      return status(reply, 201, a);
    });
  });
  r.get("/sessions/:id/uploads/:file", auth(), async (req, reply) => {
    const sid = req.params.id; await I.getSession(req.user!, sid);
    const f = uploadPath(sid, req.params.file); if (!f) return reply.code(404).send({ error: "not found" });
    reply.header("x-content-type-options", "nosniff").header("cache-control", "private, max-age=3600");
    return sendFile(reply, f, f.endsWith(".png") ? "image/png" : "image/jpeg");
  });
  // Execution history: run stage timings and AI reply timings, newest first, for comparing requests.
  r.get("/performance", auth(), async (req) => {
    const ws = req.user!.workspaceId;
    const runs = (await db().query(`SELECT id, target_url, state, created_at, run->'registry'->'release'->>'verdict' AS verdict, run->>'outcome' AS outcome, (run->>'durationMs')::bigint AS duration_ms, run->'timing' AS timing, (run->'agent'->>'calls')::int AS ai_calls
      FROM app_test_sessions WHERE workspace_id=$1 AND run IS NOT NULL ORDER BY created_at DESC LIMIT 30`, [ws])).rows;
    const replies = (await db().query(`SELECT m.id, m.session_id, s.target_url, m.created_at, m.body->'timing' AS timing, m.body->>'model' AS model, (m.body->>'cancelled')::boolean AS cancelled, m.body->>'error' AS error
      FROM app_messages m JOIN app_test_sessions s ON s.id=m.session_id WHERE s.workspace_id=$1 AND m.role='ai' AND m.body ? 'timing' AND NOT COALESCE((m.body->>'pending')::boolean, false) ORDER BY m.id DESC LIMIT 50`, [ws])).rows;
    return { runs, replies };
  });
  r.post("/sessions/:id/start", limited("start", 30, 10 * MIN), async (req) => once(req, () => I.start(req.user!, req.params.id), (id) => I.getSession(req.user!, id)));
  r.post("/sessions/:id/cancel", auth(), async (req) => I.cancel(req.user!, req.params.id));
  // ---------- runs: history per session, the dead-letter list (failed / interrupted) and retry ----------
  r.get("/sessions/:id/runs", auth(), async (req) => {
    await I.getSession(req.user!, req.params.id); // workspace check
    const runs = await R.runsOf(req.params.id);
    return Promise.all(runs.map(async (x) => ({ ...x, events: await R.eventsOf(x.id) })));
  });
  r.get("/runs/dead", auth(), async (req) => R.deadRuns(req.user!.workspaceId));
  r.post("/runs/:id/retry", limited("start", 30, 10 * MIN), async (req) => once(req, () => I.retry(req.user!, req.params.id), (id) => I.getSession(req.user!, id)));

  // ---------- live run: stream, network log, HAR, screenshots ----------
  const runDir = async (req: Req) => { await I.getSession(req.user!, req.params.id); return ensureRunDir(req.params.id); }; // getSession enforces the workspace; restored from object storage if needed
  /** Final JSON when the run is over; while it runs, the append-only .jsonl the runner writes as it goes. */
  const readJson = (f: string, dflt: unknown) => {
    try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { /* not finished yet */ }
    try { return fs.readFileSync(f.replace(/\.json$/, ".jsonl"), "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return dflt; }
  };
  /**
   * Live run stream (Server-Sent Events). Stored run events carry "id: <run>:<seq>". A browser that reconnects sends
   * Last-Event-ID and gets only what it missed, from the database; a fresh connection gets the snapshot (network log,
   * defects) plus the run's stored events so far (steps, phases, pages), then live events. Frames are never replayed,
   * and are dropped for a client whose connection is backed up (the newest is sent when it catches up).
   */
  r.get("/sessions/:id/stream", auth(), async (req, reply) => {
    const sid = req.params.id, s = await I.getSession(req.user!, sid), dir = path.join(runsDir(), sid);
    const run = (await R.runsOf(sid))[0], resume = parseEventId(String(req.headers["last-event-id"] ?? ""));
    reply.hijack(); // a long-lived Server-Sent Events response written straight to the socket
    const res = reply.raw;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    let maxSeq = 0, replaying = true, pendingFrame: BusEvent | undefined;
    const buffered: BusEvent[] = [];
    const write = (e: BusEvent | { type: string; [k: string]: unknown }, id?: string) => res.write(`${id ? `id: ${id}\n` : ""}event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    const deliver = (e: BusEvent) => {
      const { _eid, ...ev } = e;
      if (_eid) { const p = parseEventId(_eid); if (p && p.runId === run?.id) { if (p.seq <= maxSeq) return; maxSeq = p.seq; } }
      if (ev.type === "frame" && res.writableNeedDrain) { pendingFrame = e; return; } // the client is behind: keep only the newest frame
      write(ev, _eid);
    };
    res.on("drain", () => { if (pendingFrame) { const f = pendingFrame; pendingFrame = undefined; deliver(f); } });
    // Subscribe first and hold live events until the replay is written, so nothing falls in between.
    const unsub = await liveBus().subscribe(sid, (e) => (replaying ? buffered.push(e) : deliver(e)));
    const live = ["queued", "running"].includes(s.state);
    const fresh = !resume || !run || resume.runId !== run.id;
    if (fresh) write({ type: "snapshot", state: s.state, network: readJson(path.join(dir, "network.json"), []), defects: readJson(path.join(dir, "defects.json"), []), live, run: run?.id ?? null });
    if (run) for (const x of await R2.liveEventsAfter(run.id, fresh ? 0 : resume!.seq)) { if (x.seq > maxSeq) { maxSeq = x.seq; write(x.event, x.id); } }
    replaying = false;
    for (const e of buffered.splice(0)) deliver(e);
    const frame = await liveBus().lastFrame(sid); if (frame && live) deliver({ type: "frame", data: frame });
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    req.raw.on("close", () => { clearInterval(ping); unsub(); });
    return reply;
  });
  r.get("/sessions/:id/network", auth(), async (req) => readJson(path.join(await runDir(req), "network.json"), []));
  r.get("/sessions/:id/defects", auth(), async (req) => readJson(path.join(await runDir(req), "defects.json"), []));
  // Defect registry: the one source of truth for unique defects, their permanent ids (BUG-0001), status and severity.
  r.get("/sessions/:id/registry", auth(), async (req) => (await REG.sessionRegistry(req.user!.workspaceId, req.params.id, await runDir(req))) ?? { counts: null, defects: [] });
  r.get("/registry", auth(), async (req) => (await db().query(`SELECT project, count(*)::int AS total,
      count(*) FILTER (WHERE status IN ('OPEN','REOPENED','INTERMITTENT') AND first_party AND severity <> 'INFO' AND category NOT IN ('content','ai','performance'))::int AS active,
      max(updated_at) AS updated_at FROM app_defect_registry WHERE workspace_id=$1 GROUP BY project ORDER BY max(updated_at) DESC`, [req.user!.workspaceId])).rows);
  r.get("/registry/:project", auth(), async (req) => {
    const rows = await REG.projectRegistry(req.user!.workspaceId, req.params.project);
    // The latest completed run of this site: what it found (new, still there, back again, resolved) and its module results.
    const last = (await db().query(`SELECT o.session_id, max(o.observed_at) AS at FROM app_defect_observations o WHERE o.workspace_id=$1 AND o.project=$2 GROUP BY o.session_id ORDER BY at DESC LIMIT 1`,
      [req.user!.workspaceId, req.params.project.replace(/^www\./, "")])).rows[0] as { session_id: string; at: Date } | undefined;
    let latestRun: unknown;
    if (last) {
      const snap = readJson(path.join(await ensureRunDir(last.session_id).catch(() => ""), "registry.json"), {}) as { counts?: { thisRun?: unknown; active?: number }; modules?: unknown[]; defects?: { bug_no: number; seenThisRun: boolean; change: string }[] };
      latestRun = { sessionId: last.session_id, at: last.at, thisRun: snap.counts?.thisRun ?? null, modules: snap.modules ?? [], seen: (snap.defects ?? []).filter((d) => d.seenThisRun).map((d) => d.bug_no), changes: Object.fromEntries((snap.defects ?? []).filter((d) => d.change !== "unchanged").map((d) => [d.bug_no, d.change])) };
    }
    return { project: req.params.project, counts: REG.countsOf(rows), defects: rows, latestRun };
  });
  // One defect's evidence: the latest run that checked it, and the occurrences (page, screenshot, steps to reproduce) of the latest run that saw it.
  r.get("/registry/:project/:bug/evidence", auth(), async (req, reply) => {
    const e = await defectEvidence(req.user!.workspaceId, req.params.project, Number(String(req.params.bug).replace(/\D/g, "")), (sid) => ensureRunDir(sid));
    return e ?? reply.code(404).send({ error: "no such defect" });
  });
  r.get("/registry/:project/:bug/observations", auth(), async (req) => (await db().query(`SELECT o.session_id, o.observed_at, o.seen, o.covered, o.confidence, o.status, o.status_reason, o.severity, o.defect_ids, o.pages, o.scan_profile
      FROM app_defect_observations o JOIN app_defect_registry r USING (workspace_id, project, fingerprint) WHERE o.workspace_id=$1 AND o.project=$2 AND r.bug_no=$3 ORDER BY o.observed_at DESC LIMIT 100`,
      [req.user!.workspaceId, req.params.project, Number(String(req.params.bug).replace(/\D/g, ""))])).rows);
  // Visual baselines: the run's comparisons (each grid capture against the approved one) and their images. An image is
  // looked up from the run's own results by index, so no file path ever comes from the request.
  r.get("/sessions/:id/visual", auth(), async (req) => {
    const dir = await runDir(req);
    const vb = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, "visual-baseline.json"), "utf8")) as { maxRatio?: number; results?: { cell: string; route: string; status: string; ratio?: number; diff?: string; baseline?: string }[] }; } catch { return undefined; } })();
    return { maxRatio: vb?.maxRatio, results: (vb?.results ?? []).map((x, i) => ({ i, cell: x.cell, route: x.route, status: x.status, ratio: x.ratio, hasDiff: !!x.diff, hasBaseline: !!x.baseline && fs.existsSync(x.baseline) })) };
  });
  r.get("/sessions/:id/visual/:i/:kind", auth(), async (req, reply) => {
    const dir = await runDir(req), i = Number(req.params.i), kind = req.params.kind;
    const vb = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, "visual-baseline.json"), "utf8")) as { results?: { current: string; diff?: string; baseline?: string }[] }; } catch { return undefined; } })();
    const x = Number.isInteger(i) ? vb?.results?.[i] : undefined;
    const f = !x ? undefined : kind === "current" ? path.join(dir, x.current) : kind === "diff" && x.diff ? path.join(dir, x.diff) : kind === "baseline" ? x.baseline : undefined;
    if (!f || !fs.existsSync(f)) return reply.code(404).send({ error: "not found" });
    reply.header("cache-control", "private, max-age=300");
    return sendFile(reply, f, "image/png");
  });
  // Visual baselines: a person approves a run's grid captures as the site's baselines (all, or chosen "cell|route" keys).
  r.post("/sessions/:id/visual/approve", auth(), async (req) => {
    const s = await I.getSession(req.user!, req.params.id), dir = await runDir(req);
    const only = Array.isArray((req.body as { only?: unknown })?.only) ? ((req.body as { only: unknown[] }).only.filter((x) => typeof x === "string") as string[]).slice(0, 500) : undefined;
    return { approved: approveRun(dir, new URL(s.target_url).hostname, only) };
  });
  // The defect's history: every status change with its reason, run and evidence (app_defect_events).
  r.get("/registry/:project/:bug/events", auth(), async (req) => REG.defectEvents(req.user!.workspaceId, req.params.project, Number(String(req.params.bug).replace(/\D/g, ""))));
  r.patch("/registry/:project/:bug", { ...auth(), ...text("status", "reason") }, async (req, reply) => {
    const st = String(req.body?.status ?? "");
    if (!["FALSE_POSITIVE", "WONT_FIX", "AUTO"].includes(st)) return reply.code(400).send({ error: "status must be FALSE_POSITIVE, WONT_FIX or AUTO" });
    const row = await REG.setManualStatus(req.user!.workspaceId, req.params.project, Number(String(req.params.bug).replace(/\D/g, "")), st as "FALSE_POSITIVE" | "WONT_FIX" | "AUTO", String(req.body?.reason ?? "").slice(0, 300));
    if (!row) return reply.code(404).send({ error: "no such defect" });
    const last = (await db().query("SELECT session_id FROM app_defect_observations WHERE workspace_id=$1 AND project=$2 GROUP BY session_id ORDER BY max(observed_at) DESC LIMIT 1", [req.user!.workspaceId, row.project])).rows[0]?.session_id as string | undefined;
    if (last) await ensureRunDir(last).then((d) => REG.syncSnapshot(last, d, [row])).catch((e: Error) => console.warn("[registry] the run's report was not updated:", e.message));
    await audit(req.user!.workspaceId, req.user!.id, "registry.status", { project: req.params.project, bug: req.params.bug, status: st });
    return row;
  });
  r.get("/sessions/:id/har", auth(), async (req, reply) => {
    const f = path.join(await runDir(req), "network.har");
    if (!fs.existsSync(f)) return reply.code(404).send({ error: "no HAR for this session yet" });
    reply.header("content-disposition", `attachment; filename="${req.params.id}.har"`);
    return sendFile(reply, f, "application/json; charset=utf-8");
  });
  // A cross-browser grid cell's full-size capture: looked up in grid.json, served only from inside the run folder.
  r.get("/sessions/:id/grid/:cell", auth(), async (req, reply) => {
    const dir = await runDir(req);
    const grid = readJson(path.join(dir, "grid.json"), {}) as { cells?: { id: string; shot?: string }[] };
    const shot = grid.cells?.find((c) => c.id === req.params.cell)?.shot;
    const f = shot ? path.resolve(dir, shot) : "";
    if (!shot || !f.startsWith(path.resolve(dir) + path.sep) || !f.endsWith(".png") || !fs.existsSync(f)) return reply.code(404).send({ error: "no capture for this cell" });
    reply.header("cache-control", "private, max-age=300");
    return sendFile(reply, f, "image/png");
  });
  // A screenshot of the run by its path in the run folder (evidence of a defect: shots/, explore/evidence/, grid/...).
  r.get("/sessions/:id/evidence", auth(), async (req, reply) => {
    const dir = path.resolve(await runDir(req)), rel = String((req.query as { p?: string })?.p ?? "");
    const f = path.resolve(dir, rel);
    if (!rel || !f.startsWith(dir + path.sep) || !/\.(png|jpe?g)$/i.test(f) || !fs.existsSync(f)) return reply.code(404).send({ error: "no such image" });
    reply.header("x-content-type-options", "nosniff").header("cache-control", "private, max-age=300");
    return sendFile(reply, f, /\.png$/i.test(f) ? "image/png" : "image/jpeg");
  });
  r.get("/sessions/:id/files/:name", auth(), async (req, reply) => {
    const name = req.params.name;
    // D<n>.png: the live run's shots; other <name>.png: the explore engine's annotated evidence (explore/evidence/).
    const fixed = /^(final\.png|D\d{1,3}(-console|-network)?\.png|trace\.zip|console\.log)$/.test(name), evidence = !fixed && /^[A-Za-z0-9][\w-]{0,80}\.png$/.test(name);
    if (!fixed && !evidence) return reply.code(400).send({ error: "bad file name" });
    const f = path.join(await runDir(req), /^D\d/.test(name) ? "shots" : evidence ? path.join("explore", "evidence") : "", name);
    if (!fs.existsSync(f)) return reply.code(404).send({ error: "not found" });
    reply.header("cache-control", "private, max-age=300");
    if (name === "trace.zip") reply.header("content-disposition", `attachment; filename="${req.params.id}-trace.zip"`);
    return sendFile(reply, f, name.endsWith(".png") ? "image/png" : name.endsWith(".zip") ? "application/zip" : "text/plain; charset=utf-8");
  });

  // WICE: the walk-through's files (report, site map, test plan, test cases) and the regression tests of confirmed bugs.
  r.get("/sessions/:id/explore/:name", auth(), async (req, reply) => {
    const name = req.params.name;
    if (!/^(report\.json|report\.md|site-map\.(md|json)|test-plan\.md|test-cases\.(md|json)|plan-blocked\.json)$/.test(name)) return reply.code(400).send({ error: "bad file name" });
    const f = path.join(await runDir(req), "explore", name);
    if (!fs.existsSync(f)) return reply.code(404).send({ error: "not found" });
    reply.header("cache-control", "private, no-cache");
    return sendFile(reply, f, name.endsWith(".json") ? "application/json" : "text/markdown; charset=utf-8");
  });
  r.get("/sessions/:id/regression/:name", auth(), async (req, reply) => {
    const name = req.params.name;
    if (!/^bug-[\w-]{1,80}\.spec\.ts$/.test(name)) return reply.code(400).send({ error: "bad file name" });
    const f = path.join(await runDir(req), "explore", "regression", name);
    if (!fs.existsSync(f)) return reply.code(404).send({ error: "not found" });
    reply.header("content-disposition", `attachment; filename="${name}"`);
    return sendFile(reply, f, "text/plain; charset=utf-8");
  });

  // ---------- Jira: settings, drafts, push, exported log ----------
  r.get("/settings/jira", auth(), async (req) => J.getJiraSettings(req.user!.workspaceId));
  r.put("/settings/jira", { ...auth("admin"), ...body() }, async (req) => J.saveJiraSettings(req.user!, req.body ?? {}));
  r.post("/settings/jira/test", limited("check", 30, 10 * MIN, auth("admin")), async (req) => J.testJira(req.user!.workspaceId));
  r.get("/sessions/:id/drafts", auth(), async (req) => { await I.getSession(req.user!, req.params.id); return J.listDrafts(req.user!.workspaceId, req.params.id); });
  r.post("/sessions/:id/drafts", auth(), async (req) => { await I.getSession(req.user!, req.params.id); return J.createDrafts(req.user!.workspaceId, req.params.id); });
  r.patch("/drafts/:id", { ...auth(), ...body() }, async (req) => J.updateDraft(req.user!, req.params.id, req.body ?? {}));
  /** PDF reports (same QA Issue Report format). A file that cannot be read answers with a clear error. */
  const sendPdf = async (req: Req, reply: FastifyReply, { file, name }: { file: string; name: string }) => {
    reply.header("content-disposition", `${req.query.inline ? "inline" : "attachment"}; filename="${name}"`);
    try { return await sendFile(reply, file, "application/pdf"); }
    catch (e) { reply.removeHeader("content-disposition"); return reply.code(500).send({ error: `could not send the PDF: ${(e as Error).message}` }); }
  };
  // one defect, or the whole run with a cover page
  r.get("/drafts/:id/pdf", limited("pdf", 60, 10 * MIN), async (req, reply) => sendPdf(req, reply, await P.draftPdf(req.user!, req.params.id)));
  r.get("/sessions/:id/report.pdf", limited("pdf", 60, 10 * MIN), async (req, reply) => sendPdf(req, reply, await P.runPdf(req.user!, req.params.id)));
  r.get("/sessions/:id/assessment.pdf", limited("pdf", 60, 10 * MIN), async (req, reply) => sendPdf(req, reply, await P.customerPdf(req.user!, req.params.id)));
  r.post("/drafts/:id/ai", limited("ai", 30, 10 * MIN), async (req) => J.aiAnalyseDraft(req.user!, req.params.id));
  r.post("/drafts/:id/push", limited("push", 120, 10 * MIN), async (req) => once(req, () => J.pushDraft(req.user!, req.params.id), (id) => J.getDraft(req.user!.workspaceId, id)));
  r.get("/exports", auth(), async (req) => req.query.limit === undefined ? J.exportsLog(req.user!.workspaceId) : J.pageExports(req.user!.workspaceId, pageSize(req.query.limit), req.query.cursor));

  // ---------- workspace settings ----------
  r.get("/settings/browser", auth(), async (req) => ({ profile: (await workspaceProfile(req.user!.workspaceId)).name, profiles: PROFILES }));
  r.put("/settings/browser", { ...auth("admin"), ...text("profile") }, async (req) => {
    const name = str(req.body?.profile, 20); if (!PROFILES.some((p) => p.name === name)) throw bad("unknown profile");
    await db().query("INSERT INTO app_settings(workspace_id,key,value) VALUES ($1,'browserProfile',$2) ON CONFLICT (workspace_id,key) DO UPDATE SET value=EXCLUDED.value", [req.user!.workspaceId, JSON.stringify(name)]);
    await audit(req.user!.workspaceId, req.user!.id, "settings.browser", { profile: name });
    return { profile: name };
  });

  // ---------- allowed sites (scope allowlist) ----------
  r.get("/settings/domains", auth(), async (req) => S.listDomains(req.user!.workspaceId));
  r.post("/settings/domains", { ...auth("admin"), ...body({ host: TEXT, confirm: { type: "boolean" } }) }, async (req, reply) => {
    if (req.body?.confirm !== true) throw bad("confirm that you own this site or have the owner's written permission to test it");
    const added = await S.confirmDomain(req.user!, str(req.body?.host, 300), "settings");
    return status(reply, added ? 201 : 200, { added, domains: await S.listDomains(req.user!.workspaceId) });
  });
  r.delete("/settings/domains/:host", auth("admin"), async (req) => { await S.removeDomain(req.user!, req.params.host); return S.listDomains(req.user!.workspaceId); });

  // ---------- cross-browser grid (each browser x screen size in its own sandbox) ----------
  r.get("/settings/grid", auth(), async (req) => ({ ...(await G.gridSettings(req.user!.workspaceId)), options: { browsers: G.GRID_BROWSERS, viewports: G.GRID_VIEWPORTS }, isolation: await gridTier() }));
  r.put("/settings/grid", { ...auth("admin"), ...body({ enabled: { type: "boolean" }, browsers: { type: "array", maxItems: 6 }, viewports: { type: "array", maxItems: 3 }, maxPages: { type: "integer" }, concurrency: { type: "integer" } }) }, async (req) => G.saveGridSettings(req.user!, req.body ?? {}));

  // ---------- monitoring: schedules (read-only re-runs of a session) and alerts on confirmed failures ----------
  const INT = { type: "integer" }, BOOL = { type: "boolean" };
  r.get("/schedules", auth(), async (req) => M.listSchedules(req.user!.workspaceId));
  r.post("/schedules", { ...auth(), ...body({ sessionId: TEXT, everyMinutes: INT }) }, async (req, reply) =>
    status(reply, 201, await M.createSchedule(req.user!, str(req.body?.sessionId, 100), Number(req.body?.everyMinutes))));
  r.post("/schedules/:id", { ...auth(), ...body({ enabled: BOOL, everyMinutes: INT }) }, async (req) =>
    M.updateSchedule(req.user!, req.params.id, { enabled: req.body?.enabled as boolean | undefined, everyMinutes: req.body?.everyMinutes === undefined ? undefined : Number(req.body.everyMinutes) }));
  r.delete("/schedules/:id", auth(), async (req) => { await M.deleteSchedule(req.user!, req.params.id); return { ok: true }; });
  r.get("/alerts", auth(), async (req) => M.listAlerts(req.user!.workspaceId, (["open", "resolved"] as const).find((x) => x === (req.query as { state?: string }).state)));
  // The workspace's read-only database connection (Settings → Database): stored in the vault, never shown again,
  // never offered to the AI agent; "check" runs the read-only integrity checks once, so an admin sees it works.
  r.get("/settings/data", auth(), async (req) => { const v = (await listVault(req.user!.workspaceId)).find((x) => x.name === I.DATA_SECRET); return { connected: !!v, hint: v?.hint, id: v?.id, env: !!process.env.QA_DATA_DATABASE_URL }; });
  r.post("/settings/data", { ...auth("admin"), ...text("url") }, async (req) => {
    const url = str(req.body?.url, 2000);
    let u: URL; try { u = new URL(url); } catch { throw Object.assign(new Error("a postgres:// connection URL is needed"), { status: 400 }); }
    if (!/^postgres(ql)?:$/.test(u.protocol)) throw Object.assign(new Error("only PostgreSQL is supported: postgres://user:password@host:5432/database"), { status: 400 });
    const old = (await listVault(req.user!.workspaceId)).find((x) => x.name === I.DATA_SECRET);
    if (old) await deleteSecret(req.user!, old.id);
    const v = await putSecret(req.user!, I.DATA_SECRET, "token", url);
    await audit(req.user!.workspaceId, req.user!.id, "settings.data", { host: u.hostname, database: u.pathname.slice(1) });
    return { connected: true, hint: v.hint, id: v.id };
  });
  r.delete("/settings/data", auth("admin"), async (req) => { const v = (await listVault(req.user!.workspaceId)).find((x) => x.name === I.DATA_SECRET); if (v) await deleteSecret(req.user!, v.id); return { connected: false }; });
  r.post("/settings/data/check", limited("check", 30, 10 * MIN, auth("admin")), async (req) => {
    const v = (await listVault(req.user!.workspaceId)).find((x) => x.name === I.DATA_SECRET);
    const url = v ? (await revealForRun(req.user!.workspaceId, [v.id]))[I.DATA_SECRET] : process.env.QA_DATA_DATABASE_URL;
    const r0 = await dataIntegrity(url, { timeoutMs: 15_000 });
    const clean = (t: string) => (url ? t.split(url).join("[connection]") : t);
    return { ran: r0.ran, note: clean(r0.note), database: r0.database, schemas: r0.schemas, tables: r0.tables, findings: r0.findings.length };
  });
  const alertView = async (ws: string) => ({ ...(await M.getAlertSettings(ws)), mail: mailOn() });
  r.get("/settings/alerts", auth(), async (req) => alertView(req.user!.workspaceId));
  r.post("/settings/alerts", { ...auth("admin"), ...body({ webhook: { type: ["string", "null"], maxLength: 2000 }, emails: { type: "array", maxItems: 10, items: { type: "string", maxLength: 254 } } }) }, async (req) => {
    const b = (req.body ?? {}) as { webhook?: string | null; emails?: string[] };
    const emails = b.emails && [...new Set(b.emails.map(A.normEmail).filter(Boolean))], wrong = emails?.find((e) => !A.validEmail(e));
    if (wrong) throw bad(`not an e-mail address: ${wrong}`);
    await M.setAlertSettings(req.user!, { ...("webhook" in b ? { webhook: b.webhook ? str(b.webhook, 2000) : null } : {}), ...(emails ? { emails } : {}) }); // what is not sent stays as it is
    return alertView(req.user!.workspaceId);
  });
  r.post("/settings/alerts/test", limited("alert-test", 5, 10 * MIN, auth("admin")), async (req) => {
    const { emails } = await M.getAlertSettings(req.user!.workspaceId);
    if (!mailOn()) throw bad("E-mail is not set up on this server (QA_SMTP_URL).");
    if (!emails?.length) throw bad("Save at least one address first.");
    try { await sendMail({ to: emails, subject: "Agentic QA: test alert", text: "This is a test. Alerts from scheduled runs will arrive at this address.\n" }); }
    catch (e) { console.error("[mail] test alert not sent:", (e as Error).message); return Promise.reject(Object.assign(new Error("The mail server did not accept the message. The reason is in the server log."), { status: 502 })); }
    return { ok: true, sent: emails.length };
  });

  // ---------- knowledge (explore engine): what runs learnt per site, and people's corrections ----------
  // Labels are per workspace and site. A correction becomes the element's label (source "human"), overrides what runs
  // verified, is never overwritten by a run, and is kept in the corrections log; removing it hands the element back.
  const kn = () => (knowledge ??= openKnowledge({ postgres: true }));
  const site = (v: unknown) => { const d = str(v, 300).toLowerCase(); if (!d) throw bad("domain is required"); return d; };
  r.get("/knowledge/intents", auth(), async () => ({ intents: INTENTS }));
  r.get("/knowledge/sites", auth(), async (req) => (await kn()).sites(req.user!.workspaceId));
  r.get("/knowledge/labels", auth(), async (req) => (await kn()).labels(req.user!.workspaceId, site(req.query.domain)));
  r.get("/knowledge/corrections", auth(), async (req) => (await kn()).corrections(req.user!.workspaceId, req.query.domain ? site(req.query.domain) : undefined));
  r.put("/knowledge/labels", { ...auth(), ...text("domain", "key", "intent", "note") }, async (req) => {
    const domain = site(req.body?.domain), key = str(req.body?.key, 600), intent = str(req.body?.intent, 60);
    if (!key) throw bad("key is required");
    if (!(INTENTS as readonly string[]).includes(intent)) throw bad(`"${intent}" is not an intent`);
    const l = await (await kn()).correct({ workspaceId: req.user!.workspaceId, domain, elementKey: key, intent, by: req.user!.email, note: str(req.body?.note, 300) || undefined });
    await audit(req.user!.workspaceId, req.user!.id, "knowledge.correct", { domain, key, intent });
    return l;
  });
  r.delete("/knowledge/labels", auth(), async (req) => {
    const domain = site(req.query.domain), key = str(req.query.key, 600);
    const removed = await (await kn()).uncorrect(req.user!.workspaceId, domain, key, req.user!.email);
    if (!removed) throw Object.assign(new Error("that element has no correction"), { status: 404 });
    await audit(req.user!.workspaceId, req.user!.id, "knowledge.uncorrect", { domain, key });
    return { ok: true };
  });
  r.get("/knowledge/export", auth(), async (req, reply) => {
    const domain = req.query.domain ? site(req.query.domain) : undefined;
    const rows = await (await kn()).exportRows(req.user!.workspaceId, domain);
    reply.header("content-type", "application/x-ndjson; charset=utf-8").header("content-disposition", `attachment; filename="knowledge${domain ? `-${domain.replace(/[^a-z0-9.-]/g, "_")}` : ""}.jsonl"`);
    return reply.send(rows.map((x) => JSON.stringify(x)).join("\n") + (rows.length ? "\n" : ""));
  });

  // ---------- audit (admins) ----------
  r.get("/audit", auth("admin"), async (req) =>
    (await db().query("SELECT action, detail, at, user_id FROM app_audit WHERE workspace_id=$1 ORDER BY id DESC LIMIT 200", [req.user!.workspaceId])).rows);
};
