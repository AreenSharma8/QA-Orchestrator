import { db } from "./db.ts";
import type { CachedDecision, DecisionCache } from "@qa/core/decisions.ts";

/**
 * The agent's decision cache in Postgres, per workspace and site. Entries older than QA_AI_CACHE_DAYS (default 14)
 * since their last use are not returned and are removed by the janitor; QA_AI_CACHE=0 turns the cache off.
 */
const days = () => Number(process.env.QA_AI_CACHE_DAYS ?? 14);
export const aiCacheOn = () => process.env.QA_AI_CACHE !== "0";

export function dbDecisionCache(workspaceId: string, project: string): DecisionCache {
  return {
    async get(key) {
      const r = (await db().query(`UPDATE app_ai_decisions SET hits = hits + 1, last_used_at = now()
        WHERE workspace_id=$1 AND project=$2 AND key=$3 AND last_used_at > now() - make_interval(days => $4) RETURNING action, element_desc, model`, [workspaceId, project, key, days()])).rows[0];
      return r ? { action: r.action, desc: r.element_desc ?? undefined, model: r.model ?? undefined } as CachedDecision : undefined;
    },
    async put(key, d) {
      await db().query(`INSERT INTO app_ai_decisions(workspace_id, project, key, action, element_desc, model) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (workspace_id, project, key) DO UPDATE SET action=EXCLUDED.action, element_desc=EXCLUDED.element_desc, model=EXCLUDED.model, last_used_at=now()`,
        [workspaceId, project, key, JSON.stringify(d.action), d.desc ?? null, d.model ?? null]);
    },
    async drop(key) { await db().query("DELETE FROM app_ai_decisions WHERE workspace_id=$1 AND project=$2 AND key=$3", [workspaceId, project, key]); },
  };
}
/** Removes decisions not used for QA_AI_CACHE_DAYS. */
export async function pruneDecisions(): Promise<number> {
  return (await db().query("DELETE FROM app_ai_decisions WHERE last_used_at < now() - make_interval(days => $1)", [days()])).rowCount ?? 0;
}
