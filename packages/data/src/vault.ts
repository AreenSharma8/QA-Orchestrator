import { db, audit } from "./db.ts";
import type { AuthUser } from "@qa/core/roles.ts";
import { atLeast } from "@qa/core/roles.ts";
import { decryptSecret, encryptSecret, mask, newId } from "@qa/core/security.ts";

export const KINDS = ["username", "password", "token", "other"] as const;
export type VaultKind = (typeof KINDS)[number];
const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const aad = (ws: string, name: string) => `${ws}:${name}`; // binds ciphertext to its workspace and name

export interface VaultItem { id: string; name: string; kind: VaultKind; hint: string; created_at: string; created_by: string | null }

/** Lists names and masked hints only; values never leave the server through the API. */
export async function listVault(ws: string): Promise<VaultItem[]> {
  return (await db().query("SELECT id, name, kind, hint, created_at, created_by FROM app_vault WHERE workspace_id=$1 ORDER BY name", [ws])).rows;
}
export async function putSecret(u: AuthUser, name: string, kind: string, value: string): Promise<VaultItem> {
  if (!NAME_RE.test(name)) throw Object.assign(new Error("name: 1-64 letters, digits, dot, dash or underscore"), { status: 400 });
  if (!KINDS.includes(kind as VaultKind)) throw Object.assign(new Error(`kind must be one of ${KINDS.join(", ")}`), { status: 400 });
  if (typeof value !== "string" || !value || value.length > 4096) throw Object.assign(new Error("value is required (max 4096 characters)"), { status: 400 });
  const enc = encryptSecret(value, aad(u.workspaceId, name));
  const id = newId("sec");
  const r = await db().query(
    `INSERT INTO app_vault(id, workspace_id, name, kind, iv, ciphertext, tag, hint, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (workspace_id, name) DO UPDATE SET kind=EXCLUDED.kind, iv=EXCLUDED.iv, ciphertext=EXCLUDED.ciphertext, tag=EXCLUDED.tag, hint=EXCLUDED.hint, created_by=EXCLUDED.created_by, created_at=now()
     RETURNING id, name, kind, hint, created_at, created_by`,
    [id, u.workspaceId, name, kind, enc.iv, enc.ciphertext, enc.tag, mask(value, kind), u.id]);
  await audit(u.workspaceId, u.id, "vault.put", { name, kind });
  return r.rows[0];
}
export async function deleteSecret(u: AuthUser, id: string) {
  const row = (await db().query("SELECT name, created_by FROM app_vault WHERE id=$1 AND workspace_id=$2", [id, u.workspaceId])).rows[0];
  if (!row) throw Object.assign(new Error("not found"), { status: 404 });
  if (row.created_by !== u.id && !atLeast(u.role, "admin")) throw Object.assign(new Error("only the creator or an admin can delete this"), { status: 403 });
  await db().query("DELETE FROM app_vault WHERE id=$1", [id]);
  await audit(u.workspaceId, u.id, "vault.delete", { name: row.name });
}
/** Server-side only: decrypts for the runner (passed as QA_SECRET_* env vars, never logged). */
export async function revealForRun(ws: string, ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const rows = (await db().query("SELECT id, name, iv, ciphertext, tag FROM app_vault WHERE workspace_id=$1 AND id = ANY($2)", [ws, ids])).rows;
  return Object.fromEntries(rows.map((r) => [r.name, decryptSecret(r, aad(ws, r.name))]));
}
export async function secretExists(ws: string, id: string) {
  return (await db().query("SELECT id, name, kind, hint FROM app_vault WHERE workspace_id=$1 AND id=$2", [ws, id])).rows[0] as Pick<VaultItem, "id" | "name" | "kind" | "hint"> | undefined;
}
/**
 * Server-side only, for discovery and other tools that log in: decrypts secrets by name in one workspace. Every use is
 * audited (names only). Missing names are an error, so a typo never means "log in with nothing".
 */
export async function revealByName(ws: string, names: string[], actor = "cli"): Promise<Record<string, string>> {
  const rows = (await db().query("SELECT id, name, iv, ciphertext, tag FROM app_vault WHERE workspace_id=$1 AND name = ANY($2)", [ws, names])).rows;
  const missing = names.filter((n) => !rows.some((r) => r.name === n));
  if (missing.length) throw Object.assign(new Error(`not in the vault of workspace ${ws}: ${missing.join(", ")}`), { status: 404 });
  await audit(ws, null, "vault.reveal", { names, by: actor });
  return Object.fromEntries(rows.map((r) => [r.name, decryptSecret(r, aad(ws, r.name))]));
}
