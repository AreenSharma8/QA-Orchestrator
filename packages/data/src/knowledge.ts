import fs from "node:fs";
import path from "node:path";
import { db, migrate } from "./db.ts";

/**
 * The explore engine's knowledge store (explore step 5): runs, states, steps, check results, findings, the labels the
 * engine learnt, and people's corrections. Postgres when DATABASE_URL is set (the web app's database); otherwise a
 * SQLite file (Node's built-in node:sqlite, no extra dependency) for command-line runs, at QA_KNOWLEDGE_DB or
 * ./.qa/knowledge.sqlite. Both use the same tables, built from the same migration file.
 *
 * What is learnt, and when it may be reused:
 * - "human": a person's correction. Wins over everything, is never overwritten by a run.
 * - "verified": the engine acted on the element and every check after the action passed. Reused by later runs.
 * - "llm_unverified": a model's label nobody verified. Kept for review and export filtering; never reused.
 */
export type LabelSource = "verified" | "human" | "llm_unverified";
export interface StoredLabel {
  workspaceId: string; domain: string; elementKey: string; intent: string; confidence: number; source: LabelSource;
  stateFp?: string; name: string; role: string; tag: string; hrefPath: string; region: string;
  verifiedRuns: number; lastVerifiedAt?: string; updatedAt: string; updatedBy?: string;
}
export interface LabelWrite {
  elementKey: string; intent: string; confidence: number; source: "verified" | "llm_unverified";
  stateFp?: string; name: string; role: string; tag?: string; hrefPath?: string; region?: string;
}
export interface RunRecord {
  id: string; workspaceId: string; domain: string; startUrl: string; playbooks: string[]; seed?: number; locale?: string;
  startedAt: string; ms: number; states: number; actions: number; coverage: number; findings: number; stopped: string;
  stateRows: { stateId: string; url: string; normUrl: string; title: string; depth: number }[];
  steps: { step: number; from: string; to: string; elementKey: string; elementId: string; elementName: string; role: string; intent?: string; intentSource?: string; action: string; status: string; fills?: unknown; outcome?: unknown; passed: boolean }[];
  assertions: { step: number; playbook: string; checkId: string; pass: boolean; expected: string; actual: string }[];
  findingRows: { kind: string; playbook: string; checkId: string; step?: number; elementId?: string; elementName?: string; expected?: string; actual?: string; url?: string; screenshot?: string }[];
}
export interface Correction { workspaceId: string; domain: string; elementKey: string; oldIntent?: string; intent: string; by: string; note?: string; at: string }
export interface SiteSummary { domain: string; labels: number; human: number; verified: number; unverified: number; runs: number; lastRun?: string }
export interface ExportRow { domain: string; source: "verified" | "human"; intent: string; element: { key: string; name: string; role: string; tag: string; href: string; region: string }; url?: string; action?: string; run?: string; at: string }

/** A page as the walk-through last recorded it (WICE): reused while its fingerprint is unchanged. */
export interface StoredPage { path: string; pageId: string; fingerprint: string; inventory: unknown; results?: unknown; runId?: string; updatedAt: string }
export interface KnowledgeStore {
  readonly kind: "postgres" | "sqlite";
  readonly where: string;
  /** Every label of a site (all sources): the run decides what to reuse. */
  labels(workspaceId: string, domain: string): Promise<StoredLabel[]>;
  /** Saves a run with its states, steps, checks and findings, all at once. */
  saveRun(r: RunRecord): Promise<void>;
  /** Learns labels from a run. A human label is never overwritten; a verified one only by a newer verification. */
  learn(workspaceId: string, domain: string, labels: LabelWrite[]): Promise<{ verified: number; unverified: number; keptHuman: number }>;
  /** A person's correction: becomes the element's label (source "human") and is kept in the corrections log. */
  correct(c: Omit<Correction, "at" | "oldIntent"> & { name?: string; role?: string }): Promise<StoredLabel>;
  /** Removes a person's correction: the element goes back to being learnt by runs. */
  uncorrect(workspaceId: string, domain: string, elementKey: string, by: string): Promise<boolean>;
  corrections(workspaceId: string, domain?: string): Promise<Correction[]>;
  sites(workspaceId: string): Promise<SiteSummary[]>;
  /** The pages of a site as last recorded, for reuse while unchanged (WICE incremental scanning). */
  pages(workspaceId: string, domain: string): Promise<StoredPage[]>;
  /** Records (or replaces) pages with their fingerprints, inventories and results. */
  savePages(workspaceId: string, domain: string, pages: Omit<StoredPage, "updatedAt">[]): Promise<void>;
  /** Verified and human-confirmed knowledge only, as rows for a JSONL dataset. */
  exportRows(workspaceId: string, domain?: string): Promise<ExportRow[]>;
  close(): Promise<void>;
}

// ---------------- one SQL layer for both databases ----------------
type Q = (sql: string, p?: unknown[]) => Promise<Record<string, unknown>[]>;
/** q runs one statement; tx runs fn in a transaction with its own q (so concurrent callers never share one). */
interface Sql { kind: "postgres" | "sqlite"; where: string; q: Q; tx<T>(fn: (q: Q) => Promise<T>): Promise<T>; close(): Promise<void> }

const MIGRATIONS = ["0008_knowledge.sql", "0009_kn_pages.sql"].map((f) => new URL(`../migrations/${f}`, import.meta.url));
/** The SQLite form of the Postgres tables: the same files with the types SQLite lacks swapped for ones it has. */
export const sqliteSchema = () => MIGRATIONS.map((m) => fs.readFileSync(m, "utf8")).join("\n").replace(/\bjsonb\b/g, "text").replace(/\btimestamptz\b/g, "text").replace(/\bboolean\b/g, "integer");

async function postgresSql(): Promise<Sql> {
  await migrate();
  const pool = db();
  return {
    kind: "postgres", where: "Postgres (DATABASE_URL)",
    async q(sql, p = []) { return (await pool.query(sql, p)).rows; },
    async tx(fn) {
      const c = await pool.connect();
      try { await c.query("BEGIN"); const r = await fn(async (sql, p = []) => (await c.query(sql, p)).rows); await c.query("COMMIT"); return r; }
      catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
    },
    async close() { /* the pool is shared with the rest of the process */ },
  };
}

async function sqliteSql(file: string): Promise<Sql> {
  const { DatabaseSync } = await import("node:sqlite");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
  d.exec(sqliteSchema());
  // $1, $2 ... (Postgres) become ?1, ?2 ... (SQLite); booleans become 0/1.
  const conv = (sql: string) => sql.replace(/\$(\d+)/g, "?$1");
  const val = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v);
  const q: Q = async (sql, p = []) => { const st = d.prepare(conv(sql)); return /^\s*(select|with)\b|returning\b/i.test(sql) ? (st.all(...(p.map(val) as never[])) as Record<string, unknown>[]) : (st.run(...(p.map(val) as never[])), []); };
  let chain: Promise<unknown> = Promise.resolve(); // one transaction at a time on the one connection
  return {
    kind: "sqlite", where: file, q,
    tx(fn) { const run = chain.then(async () => { d.exec("BEGIN"); try { const r = await fn(q); d.exec("COMMIT"); return r; } catch (e) { d.exec("ROLLBACK"); throw e; } }); chain = run.catch(() => {}); return run; },
    async close() { d.close(); },
  };
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? undefined : String(v));
const label = (r: Record<string, unknown>): StoredLabel => ({
  workspaceId: String(r.workspace_id), domain: String(r.domain), elementKey: String(r.element_key), intent: String(r.intent), confidence: Number(r.confidence), source: r.source as LabelSource,
  stateFp: (r.state_fp as string | null) ?? undefined, name: String(r.name ?? ""), role: String(r.role ?? ""), tag: String(r.tag ?? ""), hrefPath: String(r.href_path ?? ""), region: String(r.region ?? ""),
  verifiedRuns: Number(r.verified_runs ?? 0), lastVerifiedAt: iso(r.last_verified_at), updatedAt: iso(r.updated_at)!, updatedBy: (r.updated_by as string | null) ?? undefined,
});
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));

function store(s: Sql): KnowledgeStore {
  const LABEL_COLS = "workspace_id, domain, element_key, intent, confidence, source, state_fp, name, role, tag, href_path, region, verified_runs, last_verified_at, updated_at, updated_by";
  const getLabel = async (ws: string, domain: string, key: string, q: Q = s.q) => { const r = (await q(`SELECT ${LABEL_COLS} FROM app_kn_labels WHERE workspace_id=$1 AND domain=$2 AND element_key=$3`, [ws, domain, key]))[0]; return r ? label(r) : undefined; };
  return {
    kind: s.kind, where: s.where,
    async labels(ws, domain) { return (await s.q(`SELECT ${LABEL_COLS} FROM app_kn_labels WHERE workspace_id=$1 AND domain=$2 ORDER BY element_key`, [ws, domain])).map(label); },
    async saveRun(r) {
      await s.tx(async (t) => {
        await t("INSERT INTO app_kn_runs(id, workspace_id, domain, start_url, playbooks, seed, locale, started_at, ms, states, actions, coverage, findings, stopped) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
          [r.id, r.workspaceId, r.domain, r.startUrl, JSON.stringify(r.playbooks), r.seed ?? null, r.locale ?? null, r.startedAt, r.ms, r.states, r.actions, r.coverage, r.findings, r.stopped]);
        for (const x of r.stateRows) await t("INSERT INTO app_kn_states(run_id, state_id, url, norm_url, title, depth) VALUES ($1,$2,$3,$4,$5,$6)", [r.id, x.stateId, x.url, x.normUrl, x.title, x.depth]);
        for (const x of r.steps) await t("INSERT INTO app_kn_steps(run_id, step, from_state, to_state, element_key, element_id, element_name, role, intent, intent_source, action, status, fills, outcome, passed) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
          [r.id, x.step, x.from, x.to, x.elementKey, x.elementId, x.elementName, x.role, x.intent ?? null, x.intentSource ?? null, x.action, x.status, json(x.fills), json(x.outcome), x.passed]);
        for (const x of r.assertions) await t("INSERT INTO app_kn_assertions(run_id, step, playbook, check_id, pass, expected, actual) VALUES ($1,$2,$3,$4,$5,$6,$7)", [r.id, x.step, x.playbook, x.checkId, x.pass, x.expected, x.actual]);
        for (const x of r.findingRows) await t("INSERT INTO app_kn_findings(run_id, kind, playbook, check_id, step, element_id, element_name, expected, actual, url, screenshot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
          [r.id, x.kind, x.playbook, x.checkId, x.step ?? null, x.elementId ?? null, x.elementName ?? null, x.expected ?? null, x.actual ?? null, x.url ?? null, x.screenshot ?? null]);
      });
    },
    async learn(ws, domain, labels) {
      const out = { verified: 0, unverified: 0, keptHuman: 0 }, now = new Date().toISOString();
      await s.tx(async (t) => {
        for (const l of labels) {
          const have = await getLabel(ws, domain, l.elementKey, t);
          if (have?.source === "human") { out.keptHuman++; continue; }                    // a person's word stands
          if (l.source === "llm_unverified" && have) continue;                           // never downgrade, never churn
          const runs = l.source === "verified" ? (have?.source === "verified" && have.intent === l.intent ? have.verifiedRuns + 1 : 1) : 0;
          await t(`INSERT INTO app_kn_labels(${LABEL_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
            ON CONFLICT (workspace_id, domain, element_key) DO UPDATE SET intent=excluded.intent, confidence=excluded.confidence, source=excluded.source, state_fp=excluded.state_fp,
              name=excluded.name, role=excluded.role, tag=excluded.tag, href_path=excluded.href_path, region=excluded.region, verified_runs=excluded.verified_runs,
              last_verified_at=excluded.last_verified_at, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
            [ws, domain, l.elementKey, l.intent, l.confidence, l.source, l.stateFp ?? null, l.name.slice(0, 200), l.role, l.tag ?? "", l.hrefPath ?? "", l.region ?? "", runs, l.source === "verified" ? now : null, now, "run"]);
          out[l.source === "verified" ? "verified" : "unverified"]++;
        }
      });
      return out;
    },
    async correct(c) {
      const now = new Date().toISOString();
      return s.tx(async (t) => {
        const have = await getLabel(c.workspaceId, c.domain, c.elementKey, t);
        await t("INSERT INTO app_kn_corrections(workspace_id, domain, element_key, old_intent, intent, by, note, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [c.workspaceId, c.domain, c.elementKey, have?.intent ?? null, c.intent, c.by, c.note ?? null, now]);
        await t(`INSERT INTO app_kn_labels(${LABEL_COLS}) VALUES ($1,$2,$3,$4,1,'human',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
          ON CONFLICT (workspace_id, domain, element_key) DO UPDATE SET intent=excluded.intent, confidence=1, source='human', updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
          [c.workspaceId, c.domain, c.elementKey, c.intent, have?.stateFp ?? null, c.name ?? have?.name ?? "", c.role ?? have?.role ?? "", have?.tag ?? "", have?.hrefPath ?? "", have?.region ?? "", have?.verifiedRuns ?? 0, have?.lastVerifiedAt ?? null, now, c.by]);
        return (await getLabel(c.workspaceId, c.domain, c.elementKey, t))!;
      });
    },
    async uncorrect(ws, domain, key, by) {
      const have = await getLabel(ws, domain, key);
      if (have?.source !== "human") return false;
      // Back to what runs had verified, if they had; otherwise the label goes and runs learn it again.
      if (have.verifiedRuns > 0 && have.lastVerifiedAt) await s.q("UPDATE app_kn_labels SET source='verified', updated_at=$4, updated_by=$5 WHERE workspace_id=$1 AND domain=$2 AND element_key=$3", [ws, domain, key, new Date().toISOString(), by]);
      else await s.q("DELETE FROM app_kn_labels WHERE workspace_id=$1 AND domain=$2 AND element_key=$3", [ws, domain, key]);
      await s.q("INSERT INTO app_kn_corrections(workspace_id, domain, element_key, old_intent, intent, by, note, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [ws, domain, key, have.intent, "(correction removed)", by, null, new Date().toISOString()]);
      return true;
    },
    async corrections(ws, domain) {
      return (await s.q(`SELECT * FROM app_kn_corrections WHERE workspace_id=$1 ${domain ? "AND domain=$2" : ""} ORDER BY at DESC LIMIT 200`, domain ? [ws, domain] : [ws]))
        .map((r) => ({ workspaceId: String(r.workspace_id), domain: String(r.domain), elementKey: String(r.element_key), oldIntent: (r.old_intent as string | null) ?? undefined, intent: String(r.intent), by: String(r.by), note: (r.note as string | null) ?? undefined, at: iso(r.at)! }));
    },
    async sites(ws) {
      const l = await s.q("SELECT domain, COUNT(*) AS n, SUM(CASE WHEN source='human' THEN 1 ELSE 0 END) AS h, SUM(CASE WHEN source='verified' THEN 1 ELSE 0 END) AS v, SUM(CASE WHEN source='llm_unverified' THEN 1 ELSE 0 END) AS u FROM app_kn_labels WHERE workspace_id=$1 GROUP BY domain", [ws]);
      const r = await s.q("SELECT domain, COUNT(*) AS n, MAX(started_at) AS last FROM app_kn_runs WHERE workspace_id=$1 GROUP BY domain", [ws]);
      const domains = [...new Set([...l.map((x) => String(x.domain)), ...r.map((x) => String(x.domain))])].sort();
      return domains.map((d) => { const a = l.find((x) => x.domain === d), b = r.find((x) => x.domain === d); return { domain: d, labels: Number(a?.n ?? 0), human: Number(a?.h ?? 0), verified: Number(a?.v ?? 0), unverified: Number(a?.u ?? 0), runs: Number(b?.n ?? 0), lastRun: iso(b?.last) }; });
    },
    async exportRows(ws, domain) {
      const p = domain ? [ws, domain] : [ws], dq = domain ? "AND domain=$2" : "";
      const rows: ExportRow[] = [];
      // Every step whose action passed all its checks, with the label it had then.
      for (const x of await s.q(`SELECT r.domain, r.id AS run, r.started_at, st.url, s.element_key, s.element_name, s.role, s.intent, s.action, l.tag, l.href_path, l.region
          FROM app_kn_steps s JOIN app_kn_runs r ON r.id = s.run_id JOIN app_kn_states st ON st.run_id = s.run_id AND st.state_id = s.from_state
          LEFT JOIN app_kn_labels l ON l.workspace_id = r.workspace_id AND l.domain = r.domain AND l.element_key = s.element_key
          WHERE r.workspace_id=$1 ${dq.replace("domain", "r.domain")} AND s.passed = ${s.kind === "sqlite" ? 1 : "true"} AND s.intent IS NOT NULL AND s.intent <> 'unknown' ORDER BY r.started_at, s.step`, p))
        rows.push({ domain: String(x.domain), source: "verified", intent: String(x.intent), element: { key: String(x.element_key), name: String(x.element_name), role: String(x.role), tag: String(x.tag ?? ""), href: String(x.href_path ?? ""), region: String(x.region ?? "") }, url: String(x.url), action: String(x.action), run: String(x.run), at: iso(x.started_at)! });
      // People's labels: the strongest examples there are.
      for (const l of (await s.q(`SELECT ${LABEL_COLS} FROM app_kn_labels WHERE workspace_id=$1 ${dq} AND source='human' ORDER BY element_key`, p)).map(label))
        rows.push({ domain: l.domain, source: "human", intent: l.intent, element: { key: l.elementKey, name: l.name, role: l.role, tag: l.tag, href: l.hrefPath, region: l.region }, at: l.updatedAt });
      return rows;
    },
    async pages(ws, domain) {
      const parse = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);
      return (await s.q("SELECT path, page_id, fingerprint, inventory, results, run_id, updated_at FROM app_kn_pages WHERE workspace_id=$1 AND domain=$2 ORDER BY page_id", [ws, domain]))
        .map((r) => ({ path: String(r.path), pageId: String(r.page_id), fingerprint: String(r.fingerprint), inventory: parse(r.inventory), results: r.results === null ? undefined : parse(r.results), runId: (r.run_id as string | null) ?? undefined, updatedAt: iso(r.updated_at)! }));
    },
    async savePages(ws, domain, pages) {
      const now = new Date().toISOString();
      await s.tx(async (t) => {
        for (const p of pages) {
          await t("DELETE FROM app_kn_pages WHERE workspace_id=$1 AND domain=$2 AND path=$3", [ws, domain, p.path]);
          await t("INSERT INTO app_kn_pages(workspace_id, domain, path, page_id, fingerprint, inventory, results, run_id, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            [ws, domain, p.path, p.pageId, p.fingerprint, JSON.stringify(p.inventory), json(p.results), p.runId ?? null, now]);
        }
      });
    },
    close: () => s.close(),
  };
}

/** Postgres when DATABASE_URL is set; otherwise the SQLite file (QA_KNOWLEDGE_DB, default ./.qa/knowledge.sqlite). */
export async function openKnowledge(o: { sqliteFile?: string; postgres?: boolean } = {}): Promise<KnowledgeStore> {
  const usePg = o.postgres ?? (!!process.env.DATABASE_URL && !o.sqliteFile);
  return store(usePg ? await postgresSql() : await sqliteSql(path.resolve(o.sqliteFile ?? process.env.QA_KNOWLEDGE_DB ?? path.join(".qa", "knowledge.sqlite"))));
}
