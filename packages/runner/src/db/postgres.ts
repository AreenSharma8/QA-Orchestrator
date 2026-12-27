import pg from "pg";

/**
 * Database and data integrity (spec 4.7), PostgreSQL first. READ-ONLY: every query runs inside a READ ONLY
 * transaction with a statement timeout, so nothing can be changed even by mistake. It needs a connection to a test
 * (or replica) database given by the owner (QA_DATA_DATABASE_URL); without one the module REQUIRES ACCESS.
 *
 * Checks, on the application's schemas (not pg_catalog / information_schema):
 * - no_primary_key: a table without a primary key (duplicates cannot be prevented or rows told apart);
 * - invalid_constraint: a constraint added NOT VALID and never validated (existing rows were never checked);
 * - unindexed_foreign_key: a foreign key whose columns have no index (slow joins, locks on parent deletes);
 * - missing_foreign_key: a column named <table>_id for an existing table, without a foreign key (orphans possible);
 * - duplicate_values: an email or username column without a unique constraint that already holds duplicates;
 * - sequence_near_limit: a sequence past 80 % of its maximum (inserts will start failing).
 * Writes (CRUD round trips, transactions, constraint violations) need an isolated test database and an approval
 * (core/safety-policy.ts validateDataCheck); they are not run here.
 */
export type DataCheckId = "no_primary_key" | "invalid_constraint" | "unindexed_foreign_key" | "missing_foreign_key" | "duplicate_values" | "sequence_near_limit";
export interface DataFinding { check: DataCheckId; severity: "HIGH" | "MEDIUM" | "LOW"; object: string; detail: string }
export interface DataResult { ran: boolean; note: string; database?: string; schemas: string[]; tables: number; checks: DataCheckId[]; findings: DataFinding[] }

export const DATA_CHECKS: Record<DataCheckId, { label: string; severity: DataFinding["severity"]; why: string }> = {
  no_primary_key: { label: "Table without a primary key", severity: "MEDIUM", why: "rows cannot be told apart and duplicates cannot be prevented" },
  invalid_constraint: { label: "Constraint never validated (NOT VALID)", severity: "MEDIUM", why: "the rows that existed when it was added were never checked against it" },
  unindexed_foreign_key: { label: "Foreign key without an index", severity: "LOW", why: "joins are slow and deleting a parent row locks and scans the child table" },
  missing_foreign_key: { label: "Reference column without a foreign key", severity: "LOW", why: "nothing stops rows that point to a parent that does not exist (orphans)" },
  duplicate_values: { label: "Duplicate emails or usernames", severity: "HIGH", why: "two accounts share an identifier the application treats as unique" },
  sequence_near_limit: { label: "Sequence close to its maximum", severity: "HIGH", why: "new rows will fail to insert when the sequence runs out" },
};

export async function dataIntegrity(url: string | undefined, o: { schemas?: string[]; timeoutMs?: number } = {}): Promise<DataResult> {
  const base = { schemas: [] as string[], tables: 0, checks: Object.keys(DATA_CHECKS) as DataCheckId[], findings: [] as DataFinding[] };
  if (!url) return { ran: false, note: "requires access: no test database is connected (set QA_DATA_DATABASE_URL to a read-only connection of a test or replica database)", ...base };
  const c = new pg.Client({ connectionString: url, statement_timeout: o.timeoutMs ?? 10_000, connectionTimeoutMillis: 10_000 });
  try {
    await c.connect();
    await c.query("BEGIN READ ONLY");
    const db = (await c.query("SELECT current_database() AS d")).rows[0].d as string;
    const schemas = o.schemas ?? (await c.query(`SELECT nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND nspname NOT LIKE 'pg_temp%' AND nspname NOT LIKE 'pg_toast_temp%'`)).rows.map((r) => r.nspname as string);
    const q = async <T>(sql: string, params: unknown[] = []) => (await c.query(sql, [schemas, ...params])).rows as T[];
    const findings: DataFinding[] = [], add = (check: DataCheckId, object: string, detail: string) => findings.push({ check, severity: DATA_CHECKS[check].severity, object, detail });
    const tables = await q<{ s: string; t: string; rows: number; pk: boolean }>(`SELECT n.nspname s, c.relname t, GREATEST(c.reltuples, 0)::bigint rows,
      EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p') pk
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname = ANY($1) ORDER BY 1, 2`);
    for (const t of tables) if (!t.pk) add("no_primary_key", `${t.s}.${t.t}`, `about ${t.rows} row(s)`);
    for (const r of await q<{ s: string; t: string; c: string }>(`SELECT n.nspname s, c.relname t, k.conname c FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT k.convalidated AND n.nspname = ANY($1)`))
      add("invalid_constraint", `${r.s}.${r.t}.${r.c}`, "added NOT VALID and never validated (VALIDATE CONSTRAINT)");
    for (const r of await q<{ s: string; t: string; c: string; cols: string }>(`SELECT n.nspname s, c.relname t, k.conname c, (SELECT string_agg(a.attname, ', ') FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)) cols
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE k.contype = 'f' AND n.nspname = ANY($1) AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = k.conrelid AND (i.indkey::int2[])[0:array_length(k.conkey,1)-1] @> k.conkey)`))
      add("unindexed_foreign_key", `${r.s}.${r.t}(${r.cols})`, `foreign key ${r.c} has no index on (${r.cols})`);
    const names = new Set(tables.map((t) => `${t.s}.${t.t}`));
    for (const r of await q<{ s: string; t: string; col: string }>(`SELECT n.nspname s, c.relname t, a.attname col FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped AND a.attname LIKE '%\\_id' AND n.nspname = ANY($1)
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND a.attnum = ANY(k.conkey))`)) {
      const parent = r.col.replace(/_id$/, ""), hit = [parent, `${parent}s`, `${parent}es`, parent.replace(/y$/, "ies")].find((p) => names.has(`${r.s}.${p}`));
      if (hit && hit !== r.t) add("missing_foreign_key", `${r.s}.${r.t}.${r.col}`, `points to ${r.s}.${hit} by name, without a foreign key`);
    }
    for (const r of await q<{ s: string; t: string; col: string; rows: number }>(`SELECT n.nspname s, c.relname t, a.attname col, GREATEST(c.reltuples, 0)::bigint rows FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attname IN ('email','username','user_name','login') AND n.nspname = ANY($1)
      AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND i.indnkeyatts = 1 AND i.indkey[0] = a.attnum)`)) {
      if (r.rows > 1_000_000) continue; // a full scan of a very large table is not a quick read-only check
      const d = (await c.query(`SELECT count(*)::int n FROM (SELECT lower(${pg.escapeIdentifier(r.col)}) FROM ${pg.escapeIdentifier(r.s)}.${pg.escapeIdentifier(r.t)} WHERE ${pg.escapeIdentifier(r.col)} IS NOT NULL GROUP BY 1 HAVING count(*) > 1) x`)).rows[0].n as number;
      if (d) add("duplicate_values", `${r.s}.${r.t}.${r.col}`, `${d} value(s) appear more than once (case-insensitive), and no unique constraint prevents it`);
    }
    for (const r of await q<{ s: string; q: string; pct: number }>(`SELECT schemaname s, sequencename q, round(100.0 * last_value / NULLIF(max_value, 0), 1)::float pct FROM pg_sequences WHERE schemaname = ANY($1) AND last_value IS NOT NULL AND last_value > 0.8 * max_value`))
      add("sequence_near_limit", `${r.s}.${r.q}`, `${r.pct}% of its maximum is used`);
    await c.query("ROLLBACK");
    return { ran: true, note: `${tables.length} table(s) in ${schemas.length} schema(s) checked read-only; ${findings.length} finding(s)`, database: db, schemas, tables: tables.length, checks: base.checks, findings };
  } catch (e) {
    return { ran: false, note: `could not be checked: ${(e as Error).message.split("\n")[0].slice(0, 160)}`, ...base };
  } finally { await c.end().catch(() => {}); }
}
