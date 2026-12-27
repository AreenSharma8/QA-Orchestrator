import fs from "node:fs";
import path from "node:path";
import { logEvent } from "@qa/core/log.ts";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** Errors thrown by the app carry `status` (400 bad input, 403, 404, 409 ...); Fastify's own carry `statusCode`. */
/** A database connection failure (Postgres down or unreachable), as opposed to a query error. */
export function isDbDown(e: unknown): boolean {
  const x = e as { code?: string; message?: string; errors?: unknown[] } | undefined;
  return !!x && (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "57P01", "57P03", "08001", "08006"].includes(String(x.code)) || /Connection terminated|connect ECONNREFUSED|the database system is (starting up|shutting down)/i.test(String(x.message)) || (Array.isArray(x.errors) && x.errors.some(isDbDown)));
}
export const DB_DOWN_MESSAGE = () => { let at = "the database"; try { const u = new URL(process.env.DATABASE_URL ?? ""); at = `the database at ${u.hostname}:${u.port || 5432}`; } catch { /* keep */ } return `${at} is not reachable. Start it (Docker Desktop, then docker compose up -d) and try again`; };
export function errorHandler(e: FastifyError & { status?: number }, req: FastifyRequest, reply: FastifyReply) {
  // Database down: say so (503), never a generic "internal error" or a missing workspace.
  if (isDbDown(e)) return reply.code(503).send({ error: DB_DOWN_MESSAGE(), code: "db_unavailable" });
  const s = e.status ?? e.statusCode;
  const status = s && s >= 400 && s < 600 ? s : 500;
  if (status === 500) logEvent("error", "unexpected error", { id: req.id, route: `${req.method} ${req.routeOptions?.url ?? ""}`, err: e });
  const code = typeof e.code === "string" && /^[a-z_]+$/.test(e.code) ? e.code : undefined; // the app's own codes, for the web app
  return reply.code(status).send({ error: status === 500 ? "internal error" : e.message, ...(code ? { code } : {}), ...(status === 500 ? { requestId: req.id } : {}) });
}

/** JSON bodies up to `limit` bytes; an empty body is "no body" rather than an error (as with express.json). */
export function jsonBodies(app: FastifyInstance, limit = 1024 * 1024) {
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: limit }, (_req, body, done) => {
    const text = String(body);
    if (!text.trim()) return done(null, undefined);
    try { done(null, JSON.parse(text)); } catch (e) { done(Object.assign(e as Error, { statusCode: 400 })); }
  });
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8", ".har": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".pdf": "application/pdf", ".zip": "application/zip", ".xml": "application/xml; charset=utf-8",
};
export const typeOf = (file: string) => TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";

/** Streams a file with its length and modification time. Rejects (ENOENT ...) before anything is sent. */
export async function sendFile(reply: FastifyReply, file: string, type = typeOf(file)) {
  const st = await fs.promises.stat(file);
  if (!st.isFile()) throw Object.assign(new Error("not found"), { status: 404 });
  return reply.type(type).header("content-length", st.size).header("last-modified", st.mtime.toUTCString()).send(fs.createReadStream(file));
}
