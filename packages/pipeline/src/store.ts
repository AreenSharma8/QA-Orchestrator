import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { EMBED_DIM, computeDefects, cosine, embed, findingText, type Defect, type RunRecord, type Similar } from "@qa/core/memory.ts";
import type { Finding } from "@qa/core/types.ts";

export interface Store {
  saveRun(r: RunRecord): Promise<void>;
  runs(project: string): Promise<RunRecord[]>;
  /** Exact fingerprint match first, then semantic candidates (never mixes projects). */
  similar(project: string, f: Finding, k: number, excludeRun?: string): Promise<Similar[]>;
  defects(project: string): Promise<Defect[]>;
  /** Mirror an approved/proposed catalog (files under targets/<site>/catalog stay the source of truth). */
  saveCatalog?(project: string, c: { version: number; status: string; catalogHash: string; inventoryHash: string; createdAt: string }, data: unknown): Promise<void>;
  close(): Promise<void>;
}

const NOTE = "Similarity is a retrieval signal, not proof of the same defect.";
function toSimilar(d: Defect | undefined, base: Pick<Similar, "fingerprint" | "test_name" | "summary">, score: number, match: Similar["match"]): Similar {
  return { ...base, score: Number(score.toFixed(3)), match, status: d?.status ?? "unknown", fix_commit: d?.fix_commit, note: NOTE };
}

export class FileStore implements Store {
  constructor(private dir: string) { fs.mkdirSync(dir, { recursive: true }); }
  private file = (p: string) => path.join(this.dir, `${p.replace(/[^a-z0-9_-]/gi, "_")}.history.json`);
  async runs(project: string): Promise<RunRecord[]> { try { return JSON.parse(fs.readFileSync(this.file(project), "utf8")); } catch { return []; } }
  async saveRun(r: RunRecord) { const all = await this.runs(r.project); all.push(r); fs.writeFileSync(this.file(r.project), JSON.stringify(all, null, 1)); }
  async defects(project: string) { return computeDefects(await this.runs(project)); }
  async similar(project: string, f: Finding, k: number, excludeRun?: string): Promise<Similar[]> {
    const runs = (await this.runs(project)).filter((r) => r.run_id !== excludeRun);
    const defects = new Map(computeDefects(runs).map((d) => [d.fingerprint, d]));
    const out: Similar[] = []; const seen = new Set<string>();
    const exact = runs.flatMap((r) => r.findings).filter((g) => g.fingerprint === f.fingerprint);
    if (exact.length) { const g = exact[exact.length - 1]; out.push(toSimilar(defects.get(g.fingerprint), g, 1, "exact-fingerprint")); seen.add(g.fingerprint); }
    const q = embed(findingText(f));
    const cands = new Map<string, Finding>();
    for (const g of runs.flatMap((r) => r.findings)) if (!seen.has(g.fingerprint)) cands.set(g.fingerprint, g);
    const scored = [...cands.values()].map((g) => ({ g, s: cosine(q, embed(findingText(g))) })).filter((x) => x.s >= 0.5).sort((a, b) => b.s - a.s).slice(0, k);
    for (const { g, s } of scored) out.push(toSimilar(defects.get(g.fingerprint), g, s, "semantic"));
    return out.slice(0, k);
  }
  async close() {}
}

/** PostgreSQL + pgvector. Schema in packages/data/migrations/0001_pipeline_store.sql. Every query is scoped by project (tenant isolation). */
export class PgStore implements Store {
  pool: pg.Pool;
  constructor(url: string) { this.pool = new pg.Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 10_000 }); this.pool.on("error", (e) => console.warn("[store] an idle connection was lost:", e.message)); }
  async init(schemaSql: string) { await this.pool.query(schemaSql); }
  async saveRun(r: RunRecord) {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("INSERT INTO runs(run_id, project, target, commit_sha, started, finished, environment, executed, extra) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)", [r.run_id, r.project, r.target, r.commit, r.started, r.finished, r.environment, JSON.stringify(r.executed), r.extra ? JSON.stringify(r.extra) : null]);
      for (const f of r.findings) await c.query("INSERT INTO findings(run_id, project, fingerprint, test_name, summary, data, embedding) VALUES ($1,$2,$3,$4,$5,$6,$7::vector)", [r.run_id, r.project, f.fingerprint, f.test_name, f.summary, JSON.stringify(f), `[${embed(findingText(f)).join(",")}]`]);
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
  }
  async runs(project: string): Promise<RunRecord[]> {
    const rs = await this.pool.query("SELECT * FROM runs WHERE project=$1 ORDER BY started", [project]);
    const out: RunRecord[] = [];
    for (const r of rs.rows) {
      const fs_ = await this.pool.query("SELECT data FROM findings WHERE run_id=$1 AND project=$2 ORDER BY id", [r.run_id, project]);
      out.push({ run_id: r.run_id, project, target: r.target, commit: r.commit_sha, started: new Date(r.started).toISOString(), finished: new Date(r.finished).toISOString(), environment: r.environment, executed: r.executed, findings: fs_.rows.map((x) => x.data), extra: r.extra ?? undefined });
    }
    return out;
  }
  async defects(project: string) { return computeDefects(await this.runs(project)); }
  async similar(project: string, f: Finding, k: number, excludeRun?: string): Promise<Similar[]> {
    const defects = new Map(computeDefects((await this.runs(project)).filter((r) => r.run_id !== excludeRun)).map((d) => [d.fingerprint, d]));
    const out: Similar[] = []; const seen = new Set<string>();
    const ex = await this.pool.query("SELECT fingerprint, test_name, summary FROM findings WHERE project=$1 AND fingerprint=$2 AND run_id <> $3 ORDER BY id DESC LIMIT 1", [project, f.fingerprint, excludeRun ?? ""]);
    if (ex.rows[0]) { out.push(toSimilar(defects.get(f.fingerprint), ex.rows[0], 1, "exact-fingerprint")); seen.add(f.fingerprint); }
    const q = `[${embed(findingText(f)).join(",")}]`;
    const sem = await this.pool.query("SELECT DISTINCT ON (fingerprint) fingerprint, test_name, summary, 1 - (embedding <=> $2::vector) AS score FROM findings WHERE project=$1 AND run_id <> $3 ORDER BY fingerprint, embedding <=> $2::vector", [project, q, excludeRun ?? ""]);
    for (const r of sem.rows.filter((r) => !seen.has(r.fingerprint) && r.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, k)) out.push(toSimilar(defects.get(r.fingerprint), r, Number(r.score), "semantic"));
    return out.slice(0, k);
  }
  async saveCatalog(project: string, c: { version: number; status: string; catalogHash: string; inventoryHash: string; createdAt: string }, data: unknown) {
    await this.pool.query("INSERT INTO test_catalogs(project, version, status, catalog_hash, inventory_hash, created_at, data) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (project, version) DO UPDATE SET status=EXCLUDED.status, catalog_hash=EXCLUDED.catalog_hash, inventory_hash=EXCLUDED.inventory_hash, data=EXCLUDED.data", [project, c.version, c.status, c.catalogHash, c.inventoryHash, c.createdAt, JSON.stringify(data)]);
  }
  async close() { await this.pool.end(); }
}
export { EMBED_DIM };

export async function openStore(dataDir: string): Promise<Store> {
  if (process.env.DATABASE_URL) {
    const s = new PgStore(process.env.DATABASE_URL);
    await s.init(fs.readFileSync(new URL("../../data/migrations/0001_pipeline_store.sql", import.meta.url), "utf8"));
    return s;
  }
  return new FileStore(path.join(dataDir, "history"));
}
