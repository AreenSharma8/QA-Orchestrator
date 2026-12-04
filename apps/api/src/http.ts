import fs from "node:fs";
import path from "node:path";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** Errors thrown by the app carry `status` (400 bad input, 403, 404, 409 ...); Fastify's own carry `statusCode`. */
export function errorHandler(e: FastifyError & { status?: number }, _req: FastifyRequest, reply: FastifyReply) {
  const s = e.status ?? e.statusCode;
  const status = s && s >= 400 && s < 600 ? s : 500;
  if (status === 500) console.error("[api]", e);
  return reply.code(status).send({ error: status === 500 ? "internal error" : e.message });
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
