import type pg from "pg";

/**
 * Empties the web-app schema of the TEST database (TEST_DATABASE_URL, never the dev database) so migrate() rebuilds it.
 * Drops every app_* table and the migration record; the pipeline store's tables (runs, findings ...) are left alone.
 */
export async function resetAppSchema(pool: pg.Pool) {
  const t = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'app\_%'")).rows.map((r) => `"${r.tablename}"`);
  if (t.length) await pool.query(`DROP TABLE IF EXISTS ${t.join(", ")} CASCADE`);
  await pool.query("DROP TABLE IF EXISTS schema_migrations");
}
