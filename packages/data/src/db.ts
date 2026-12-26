import fs from "node:fs";
import crypto from "node:crypto";
import pg from "pg";

let pool: pg.Pool | undefined;
const num = (name: string, d: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : d; };
/** The web app requires PostgreSQL (users, workspaces, vault, sessions). */
export function db(): pg.Pool {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the web app (start Postgres with: docker compose up -d postgres)");
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: num("QA_DB_POOL", 8), connectionTimeoutMillis: 10_000,
      statement_timeout: num("QA_DB_TIMEOUT_MS", 60_000), idle_in_transaction_session_timeout: 120_000, keepAlive: true });
    // An idle connection dropped by the server (a restart, a failover) is replaced on the next query; unhandled, it would end the process.
    pool.on("error", (e) => console.warn("[db] an idle connection was lost:", e.message));
  }
  return pool;
}
const MIGRATIONS = new URL("../migrations/", import.meta.url);
const MIGRATION_LOCK = 74_510_231; // pg_advisory_lock key: one migrator at a time (API, worker and tests may start together)
export interface Migration { version: number; name: string; sql: string; checksum: string }
/** Numbered files `NNNN_name.sql` in packages/data/migrations, in order. Line endings do not change the checksum. */
export function migrations(): Migration[] {
  return fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort().map((f) => {
    const sql = fs.readFileSync(new URL(f, MIGRATIONS), "utf8").replace(/\r\n/g, "\n");
    return { version: Number(f.slice(0, 4)), name: f.slice(5, -4), sql, checksum: crypto.createHash("sha256").update(sql).digest("hex") };
  });
}
/**
 * Applies the migrations not yet recorded in schema_migrations, each in its own transaction. An applied migration whose
 * file changed is an error: fix forward with a new numbered file instead of editing an old one.
 */
export async function migrate(): Promise<{ applied: string[] }> {
  const c = await db().connect(), applied: string[] = [];
  try {
    await c.query("SET statement_timeout = 0"); // building an index, or waiting for another migrator, may take long
    await c.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Map((await c.query("SELECT version, checksum FROM schema_migrations")).rows.map((r) => [r.version as number, r.checksum as string]));
    for (const m of migrations()) {
      const have = done.get(m.version);
      if (have) { if (have !== m.checksum) throw new Error(`migration ${m.version}_${m.name} was changed after it was applied; add a new migration instead`); continue; }
      try {
        await c.query("BEGIN");
        await c.query(m.sql);
        await c.query("INSERT INTO schema_migrations(version, name, checksum) VALUES ($1,$2,$3)", [m.version, m.name, m.checksum]);
        await c.query("COMMIT");
        applied.push(`${m.version}_${m.name}`);
      } catch (e) { await c.query("ROLLBACK"); throw Object.assign(new Error(`migration ${m.version}_${m.name} failed: ${(e as Error).message}`), { cause: e }); }
    }
  } finally {
    await c.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => {});
    await c.query("RESET statement_timeout").catch(() => {});
    c.release();
  }
  return { applied };
}
export async function audit(workspaceId: string | null, userId: string | null, action: string, detail: Record<string, unknown> = {}) {
  await db().query("INSERT INTO app_audit(workspace_id, user_id, action, detail) VALUES ($1,$2,$3,$4)", [workspaceId, userId, action, JSON.stringify(detail)]);
}
export async function closeDb() { if (pool) { await pool.end(); pool = undefined; } }
