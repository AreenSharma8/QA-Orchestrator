import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectsCommand, CreateBucketCommand, HeadBucketCommand } from "@aws-sdk/client-s3";
import { db } from "./db.ts";
import { runsDir } from "./runs.ts";
import { redactText } from "@qa/core/redaction.ts";

/**
 * Run evidence in object storage (MinIO locally, S3 in production). Off unless QA_S3_ENDPOINT (or QA_S3_BUCKET on AWS)
 * is set: then a run's folder is uploaded when the run ends, text files redacted first, within size limits, and kept
 * for QA_EVIDENCE_RETENTION_DAYS. The local folder stays as a cache; ensureRunDir() restores it from storage when it is
 * gone (another machine, a cleaned disk), so reports, PDFs and Jira exports work either way.
 */
const MB = 1024 * 1024;
const cfg = () => ({
  endpoint: process.env.QA_S3_ENDPOINT, bucket: process.env.QA_S3_BUCKET ?? "qa-evidence", region: process.env.QA_S3_REGION ?? "us-east-1",
  accessKeyId: process.env.QA_S3_ACCESS_KEY, secretAccessKey: process.env.QA_S3_SECRET_KEY,
  maxFile: Number(process.env.QA_EVIDENCE_MAX_FILE_MB ?? 100) * MB, maxRun: Number(process.env.QA_EVIDENCE_MAX_RUN_MB ?? 500) * MB,
  retentionDays: Number(process.env.QA_EVIDENCE_RETENTION_DAYS ?? 30),
});
export const evidenceStoreOn = () => !!(process.env.QA_S3_ENDPOINT || process.env.QA_S3_BUCKET);

let client: S3Client | undefined, bucketReady: Promise<void> | undefined;
function s3(): S3Client {
  const c = cfg();
  return (client ??= new S3Client({ region: c.region, endpoint: c.endpoint, forcePathStyle: !!c.endpoint, requestHandler: { connectionTimeout: 10_000, requestTimeout: 120_000 },
    ...(c.accessKeyId && c.secretAccessKey ? { credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } } : {}) }));
}
async function ensureBucket() {
  bucketReady ??= (async () => {
    const Bucket = cfg().bucket;
    try { await s3().send(new HeadBucketCommand({ Bucket })); } catch { await s3().send(new CreateBucketCommand({ Bucket })).catch((e) => { if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(String(e?.name))) throw e; }); }
  })().catch((e) => { bucketReady = undefined; throw e; });
  return bucketReady;
}
export function resetEvidenceClient() { client?.destroy(); client = undefined; bucketReady = undefined; }

const TEXT = /\.(json|jsonl|har|log|txt|md|html|csv|xml)$/i;
const TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webm": "video/webm", ".zip": "application/zip", ".pdf": "application/pdf",
  ".json": "application/json", ".jsonl": "application/x-ndjson", ".har": "application/json", ".log": "text/plain", ".txt": "text/plain", ".md": "text/markdown", ".html": "text/html" };
const typeOf = (f: string) => TYPES[path.extname(f).toLowerCase()] ?? "application/octet-stream";
function* walk(dir: string, base = dir): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, base); else if (e.isFile()) yield path.relative(base, p).split(path.sep).join("/");
  }
}

export interface UploadReport { stored: number; skipped: { file: string; reason: string }[]; bytes: number }
/**
 * Uploads a finished run's folder. Text files pass central redaction (with the run's registered secrets) before upload;
 * files over QA_EVIDENCE_MAX_FILE_MB, or past QA_EVIDENCE_MAX_RUN_MB for the run, are recorded as skipped.
 * Written to app_evidence; uploading the same run again replaces its rows (idempotent).
 */
export async function uploadRunEvidence(run: { id: string; session_id: string; workspace_id: string }, dir: string): Promise<UploadReport> {
  const report: UploadReport = { stored: 0, skipped: [], bytes: 0 };
  if (!evidenceStoreOn() || !fs.existsSync(dir)) return report;
  const c = cfg(); await ensureBucket();
  const expires = new Date(Date.now() + c.retentionDays * 86_400_000);
  const files = [...walk(dir)].sort((a, b) => fs.statSync(path.join(dir, a)).size - fs.statSync(path.join(dir, b)).size); // small first: a limit hits the big ones
  for (const rel of files) {
    const abs = path.join(dir, rel), size = fs.statSync(abs).size;
    let body: Buffer | undefined, reason: string | undefined, redacted = false;
    if (size > c.maxFile) reason = `larger than ${Math.round(c.maxFile / MB)} MB`;
    else if (report.bytes + size > c.maxRun) reason = `run over ${Math.round(c.maxRun / MB)} MB`;
    else {
      body = fs.readFileSync(abs);
      if (TEXT.test(rel)) { const t = body.toString("utf8"), r = redactText(t, run.id); redacted = true; if (r !== t) body = Buffer.from(r, "utf8"); }
    }
    const key = body ? `${run.workspace_id}/${run.session_id}/${run.id}/${rel}` : null;
    if (body && key) { await s3().send(new PutObjectCommand({ Bucket: c.bucket, Key: key, Body: body, ContentType: typeOf(rel) })); report.stored++; report.bytes += body.length; }
    else report.skipped.push({ file: rel, reason: reason! });
    await db().query(`INSERT INTO app_evidence(run_id, session_id, rel_path, object_key, size_bytes, sha256, content_type, redacted, skipped, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (run_id, rel_path) DO UPDATE SET object_key=EXCLUDED.object_key, size_bytes=EXCLUDED.size_bytes,
      sha256=EXCLUDED.sha256, content_type=EXCLUDED.content_type, redacted=EXCLUDED.redacted, skipped=EXCLUDED.skipped, created_at=now(), expires_at=EXCLUDED.expires_at`,
      [run.id, run.session_id, rel, key, body?.length ?? size, body ? crypto.createHash("sha256").update(body).digest("hex") : null, typeOf(rel), redacted, reason ?? null, key ? expires : null]);
  }
  return report;
}

/**
 * The session's run folder on local disk, restored from object storage when it is missing (latest run with stored
 * evidence). Returns the folder path either way; callers then read files as before.
 */
export async function ensureRunDir(sid: string): Promise<string> {
  const dir = path.join(runsDir(), sid);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) return dir;
  if (!evidenceStoreOn()) return dir;
  const rows = (await db().query(`SELECT e.rel_path, e.object_key FROM app_evidence e
      WHERE e.session_id=$1 AND e.object_key IS NOT NULL AND (e.expires_at IS NULL OR e.expires_at > now())
        AND e.run_id = (SELECT run_id FROM app_evidence WHERE session_id=$1 AND object_key IS NOT NULL ORDER BY created_at DESC LIMIT 1)`, [sid])).rows as { rel_path: string; object_key: string }[];
  for (const r of rows) {
    const to = path.join(dir, ...r.rel_path.split("/"));
    if (!to.startsWith(dir + path.sep)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const o = await s3().send(new GetObjectCommand({ Bucket: cfg().bucket, Key: r.object_key }));
    await pipeline(o.Body as Readable, fs.createWriteStream(to));
  }
  return dir;
}

/** Deletes stored evidence past its retention (objects first, then the rows). */
export async function sweepEvidence(): Promise<{ objects: number }> {
  if (!evidenceStoreOn()) return { objects: 0 };
  const rows = (await db().query("SELECT run_id, rel_path, object_key FROM app_evidence WHERE object_key IS NOT NULL AND expires_at < now() LIMIT 1000")).rows as { run_id: string; rel_path: string; object_key: string }[];
  for (let i = 0; i < rows.length; i += 500) {
    const part = rows.slice(i, i + 500);
    await s3().send(new DeleteObjectsCommand({ Bucket: cfg().bucket, Delete: { Objects: part.map((r) => ({ Key: r.object_key })), Quiet: true } }));
    await db().query("UPDATE app_evidence SET object_key=NULL, skipped='expired' WHERE (run_id, rel_path) IN (SELECT * FROM unnest($1::text[], $2::text[]))", [part.map((r) => r.run_id), part.map((r) => r.rel_path)]);
  }
  return { objects: rows.length };
}
