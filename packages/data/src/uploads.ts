import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImageIn } from "@qa/ai/client.ts";

const err = (status: number, m: string) => Object.assign(new Error(m), { status });

/** Images attached to chat messages, stored per session outside the run folder (a run clears its folder). */
export const uploadsDir = () => path.resolve(process.env.QA_WEB_UPLOADS_DIR ?? "uploads-web"); // not under the run folder, which a run clears
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024, MAX_PER_MESSAGE = 4, MAX_PER_SESSION = 60;
const FILE_ID = /^[0-9a-f]{24}\.(png|jpg)$/, SESSION_ID = /^ts_[A-Za-z0-9_-]{6,40}$/;
export interface Attachment { id: string; type: string; size: number; name?: string }

/** File type from its first bytes (the declared type and the file name are not trusted). */
export function sniff(b: Buffer): "png" | "jpg" | "webp" | "gif" | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) return "gif";
  return undefined;
}
const cleanName = (n?: string) => (n ?? "").split(/[\\/]/).pop()!.replace(/[^\w .()-]/g, "").replace(/^\.+/, "").trim().slice(0, 80) || undefined; // base name only
const mime = (id: string) => (id.endsWith(".png") ? "image/png" : "image/jpeg");

/** Stores one image for a session. PNG and JPEG only (the web app converts WEBP, GIF and large images before sending). */
export function saveUpload(sid: string, buf: Buffer, name?: string): Attachment {
  if (!SESSION_ID.test(sid)) throw err(400, "bad session id");
  if (!buf?.length) throw err(400, "The file is empty.");
  if (buf.length > MAX_UPLOAD_BYTES) throw err(413, `The image is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
  const kind = sniff(buf);
  if (kind === "webp" || kind === "gif") throw err(415, `${kind.toUpperCase()} images are converted to JPEG by the app before upload; send PNG or JPEG.`);
  if (!kind) throw err(415, "Only images can be attached (PNG, JPG/JPEG or WEBP).");
  const dir = path.join(uploadsDir(), sid);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).length >= MAX_PER_SESSION) throw err(429, `This session already has ${MAX_PER_SESSION} images.`);
  const id = `${crypto.randomBytes(12).toString("hex")}.${kind}`;
  fs.writeFileSync(path.join(dir, id), buf, { flag: "wx" });
  return { id, type: mime(id), size: buf.length, name: cleanName(name) };
}
export function uploadPath(sid: string, id: string): string | undefined {
  if (!SESSION_ID.test(sid) || !FILE_ID.test(id)) return undefined;
  const f = path.join(uploadsDir(), sid, id);
  return fs.existsSync(f) ? f : undefined;
}
/** The attachments a message refers to: ids this session uploaded, at most MAX_PER_MESSAGE. */
export function checkAttachments(sid: string, raw: unknown): Attachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw err(400, "attachments must be a list");
  if (raw.length > MAX_PER_MESSAGE) throw err(400, `At most ${MAX_PER_MESSAGE} images per message.`);
  return raw.map((x) => {
    const id = String((x as { id?: unknown })?.id ?? x), f = uploadPath(sid, id);
    if (!f) throw err(400, "An attached image was not found; attach it again.");
    return { id, type: mime(id), size: fs.statSync(f).size, name: cleanName((x as { name?: string })?.name) };
  });
}
export function loadImages(sid: string, ids: string[]): ImageIn[] {
  return ids.flatMap((id) => { const f = uploadPath(sid, id); return f ? [{ data: fs.readFileSync(f).toString("base64"), type: mime(id) }] : []; });
}
