/**
 * Identity v2 backfill: records the v2 fingerprint and structured identity (packages/core/src/defect-identity.ts) on
 * registry rows created before v2, from the runs' own files, without waiting for each defect to be seen again.
 * Row keys, BUG numbers, statuses and history are not touched; each upgraded row gets an `identity_upgraded` event.
 *
 *   npx tsx scripts/identity-backfill.ts [runs-dir]            dry run: what would be upgraded
 *   npx tsx scripts/identity-backfill.ts [runs-dir] --apply    write (back the database up first)
 */
import fs from "node:fs";
import path from "node:path";
import { candidatesOf } from "@qa/data/registry.ts";
import { closeDb, db } from "@qa/data/db.ts";

const apply = process.argv.includes("--apply");
const runsDir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "runs-web";
const hasV2 = (await db().query("SELECT 1 FROM information_schema.columns WHERE table_name='app_defect_registry' AND column_name='fingerprint_v2'")).rowCount;
if (apply && !hasV2) { console.error("Migration 0012_identity_v2 is not applied yet: start the API once (it migrates), then run again."); process.exit(1); }

const rows = (await db().query(`SELECT workspace_id, project, fingerprint, bug_no, status${hasV2 ? ", fingerprint_v2" : ""} FROM app_defect_registry`)).rows as
  { workspace_id: string; project: string; fingerprint: string; bug_no: number; status: string; fingerprint_v2?: string | null }[];
const todo = new Map(rows.filter((r) => !r.fingerprint_v2).map((r) => [`${r.workspace_id}|${r.project}|${r.fingerprint}`, r]));
const sessions = (await db().query("SELECT id, workspace_id, target_url FROM app_test_sessions ORDER BY created_at DESC")).rows as { id: string; workspace_id: string; target_url: string }[];

let upgraded = 0, scanned = 0;
for (const s of sessions) {
  if (!todo.size) break;
  const dir = path.join(runsDir, s.id);
  if (!fs.existsSync(path.join(dir, "defects.json"))) continue;
  let project = ""; try { project = new URL(s.target_url).hostname.replace(/^www\./, ""); } catch { continue; }
  scanned++;
  for (const c of candidatesOf(dir, project)) {
    const k = `${s.workspace_id}|${project}|${c.legacyFingerprint}`, r = todo.get(k);
    if (!r) continue;
    todo.delete(k); upgraded++;
    console.log(`${apply ? "upgrade" : "would upgrade"} ${project} BUG-${String(r.bug_no).padStart(4, "0")} ${c.legacyFingerprint} → ${c.fingerprint} (${c.category}/${c.check})`);
    if (apply) {
      await db().query("UPDATE app_defect_registry SET fingerprint_v2=$4, identity=$5 WHERE workspace_id=$1 AND project=$2 AND fingerprint=$3 AND fingerprint_v2 IS NULL", [r.workspace_id, project, r.fingerprint, c.fingerprint, JSON.stringify(c.identity)]);
      await db().query(`INSERT INTO app_defect_events(workspace_id, project, fingerprint, kind, from_status, to_status, reason, session_id) VALUES ($1,$2,$3,'identity_upgraded',$4,$4,$5,NULL)`,
        [r.workspace_id, project, r.fingerprint, r.status, `identity v2 recorded by the backfill from run ${s.id}; the BUG number and history are kept`]);
    }
  }
}
console.log(`${scanned} run(s) read; ${upgraded} row(s) ${apply ? "upgraded" : "can be upgraded"}; ${todo.size} row(s) without a matching run (they upgrade when seen again).`);
await closeDb();
