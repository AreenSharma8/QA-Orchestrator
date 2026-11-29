import fs from "node:fs";
import pg from "pg";

let pool: pg.Pool | undefined;
/** The web app requires PostgreSQL (users, workspaces, vault, sessions). */
export function db(): pg.Pool {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for the web app (start Postgres with: docker compose up -d postgres)");
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
  }
  return pool;
}
export async function migrate(): Promise<void> {
  const p = db();
  await p.query(fs.readFileSync(new URL("../../../db/schema.sql", import.meta.url), "utf8"));
  await p.query(fs.readFileSync(new URL("../../../db/app.sql", import.meta.url), "utf8"));
}
export async function audit(workspaceId: string | null, userId: string | null, action: string, detail: Record<string, unknown> = {}) {
  await db().query("INSERT INTO app_audit(workspace_id, user_id, action, detail) VALUES ($1,$2,$3,$4)", [workspaceId, userId, action, JSON.stringify(detail)]);
}
export async function closeDb() { if (pool) { await pool.end(); pool = undefined; } }
