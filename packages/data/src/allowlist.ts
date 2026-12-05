import { db, audit } from "./db.ts";
import { projectOf } from "@qa/core/runstate.ts";
import { atLeast, type AuthUser } from "@qa/core/roles.ts";
import { productionReason } from "@qa/core/scope.ts";

/**
 * Scope allowlist: hosts a workspace may test. An owner or admin confirms a site (in the intake chat by confirming the
 * authorization question, or in Settings); members can test confirmed sites but cannot add new ones. Exact host match
 * after "www." is removed: confirming shop.com does not allow api.shop.com.
 */
export interface ScopeDomain { host: string; confirmed_by: string | null; confirmed_by_email: string | null; confirmed_at: string; source: string; note: string | null }

const err = (status: number, m: string) => Object.assign(new Error(m), { status });
/** A host as stored: lower case, no "www.", no port. Throws on anything that is not a host name or IP. */
export function normalizeHost(input: string): string {
  const raw = String(input ?? "").trim();
  const h = projectOf(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!/^([a-z0-9-]+\.)*[a-z0-9-]+$|^\[?[0-9a-f:.]+\]?$/i.test(h) || h.length > 253) throw err(400, "enter a host name like shop.example.com");
  return h;
}

export async function isAllowed(workspaceId: string, urlOrHost: string): Promise<boolean> {
  return !!(await db().query("SELECT 1 FROM app_scope_domains WHERE workspace_id=$1 AND host=$2", [workspaceId, normalizeHost(urlOrHost)])).rowCount;
}
/** Throws 403 unless the site is on the workspace's allowlist. */
export async function assertAllowed(workspaceId: string, urlOrHost: string) {
  const prod = productionReason(urlOrHost); if (prod) throw err(403, prod);
  if (!(await isAllowed(workspaceId, urlOrHost))) throw err(403, `${normalizeHost(urlOrHost)} is not on this workspace's list of allowed sites. An owner or admin must confirm it first (Settings → Allowed sites).`);
}
/** Adds a site, confirmed by `u` (owner or admin only). Returns false if it was already there. */
export async function confirmDomain(u: AuthUser, urlOrHost: string, source: "intake" | "settings", note?: string): Promise<boolean> {
  if (!atLeast(u.role, "admin")) throw err(403, "only an owner or admin can add a site to the allowed list");
  const prod = productionReason(urlOrHost); if (prod) throw err(403, prod);
  const host = normalizeHost(urlOrHost);
  const r = await db().query("INSERT INTO app_scope_domains(workspace_id, host, confirmed_by, source, note) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING", [u.workspaceId, host, u.id, source, note ?? null]);
  if (r.rowCount) await audit(u.workspaceId, u.id, "scope.confirm", { host, source });
  return !!r.rowCount;
}
export async function removeDomain(u: AuthUser, host: string) {
  if (!atLeast(u.role, "admin")) throw err(403, "only an owner or admin can remove an allowed site");
  const h = normalizeHost(host);
  const r = await db().query("DELETE FROM app_scope_domains WHERE workspace_id=$1 AND host=$2", [u.workspaceId, h]);
  if (!r.rowCount) throw err(404, `${h} is not on the list`);
  await audit(u.workspaceId, u.id, "scope.remove", { host: h });
}
export async function listDomains(workspaceId: string): Promise<ScopeDomain[]> {
  return (await db().query(`SELECT d.host, d.confirmed_by, u.email AS confirmed_by_email, d.confirmed_at, d.source, d.note
      FROM app_scope_domains d LEFT JOIN app_users u ON u.id = d.confirmed_by WHERE d.workspace_id=$1 ORDER BY d.host`, [workspaceId])).rows;
}
