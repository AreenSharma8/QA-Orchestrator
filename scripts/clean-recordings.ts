/**
 * Lists the recordings (trace.zip, network.har) of old runs and, with --apply, removes them:
 *   npm run clean:recordings -- [--days 14] [--apply]
 * The rules are in packages/data/src/retention.ts. Without --apply nothing changes.
 */
import { closeDb } from "@qa/data/db.ts";
import { listRecordings, sweepRecordings, type RecordingRow } from "@qa/data/retention.ts";

const args = process.argv.slice(2), apply = args.includes("--apply"), i = args.indexOf("--days"), days = i >= 0 ? Number(args[i + 1]) : Number(process.env.QA_RETAIN_TRACE_DAYS || 14);
if (!Number.isFinite(days) || days < 0) throw new Error("--days needs a number, 0 or more");
const mb = (rows: RecordingRow[]) => `${Math.round(rows.reduce((n, r) => n + r.bytes, 0) / 1048576)} MB`;
const all = await listRecordings(days);
for (const r of all) console.log(`${r.keep ? "keep  " : apply ? "remove" : "would remove"} ${r.sid}  ${r.site}  ${r.finishedAt?.slice(0, 10) ?? "-"}  ${mb([r])}${r.keep ? `  (${r.keep})` : ""}`);
const go = all.filter((r) => !r.keep);
if (apply) { const gone = await sweepRecordings(days); console.log(`Removed the recordings of ${gone.length} run(s), ${mb(gone)}.`); }
else console.log(`${go.length} run(s), ${mb(go)} can go; ${mb(all.filter((r) => r.keep))} stay. Run again with --apply to remove them.`);
await closeDb();
