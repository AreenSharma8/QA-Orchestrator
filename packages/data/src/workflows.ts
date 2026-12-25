import { db } from "./db.ts";
import type { WorkflowCache, WorkflowEntry } from "@qa/core/workflows.ts";

/**
 * The workflow cache in Postgres, per workspace and site (core/workflows.ts). Like the AI decision cache it is turned
 * off with QA_AI_CACHE=0, and entries unused for QA_AI_CACHE_DAYS (default 14) are not returned and are pruned.
 */
const days = () => Number(process.env.QA_AI_CACHE_DAYS ?? 14);
export function dbWorkflowCache(workspaceId: string, project: string): WorkflowCache {
  return {
    async get(signature) {
      const r = (await db().query(`UPDATE app_workflow_cache SET last_used_at = now() WHERE workspace_id=$1 AND project=$2 AND signature=$3 AND last_used_at > now() - make_interval(days => $4) RETURNING entry`,
        [workspaceId, project, signature, days()])).rows[0];
      return r ? (r.entry as WorkflowEntry) : undefined;
    },
    async put(e) {
      await db().query(`INSERT INTO app_workflow_cache(workspace_id, project, signature, quest, entry) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (workspace_id, project, signature) DO UPDATE SET quest=EXCLUDED.quest, entry=EXCLUDED.entry, last_used_at=now()`, [workspaceId, project, e.signature, e.quest, JSON.stringify(e)]);
    },
    async drop(signature) { await db().query("DELETE FROM app_workflow_cache WHERE workspace_id=$1 AND project=$2 AND signature=$3", [workspaceId, project, signature]); },
  };
}
export async function pruneWorkflows(): Promise<number> {
  return (await db().query("DELETE FROM app_workflow_cache WHERE last_used_at < now() - make_interval(days => $1)", [days()])).rowCount ?? 0;
}
