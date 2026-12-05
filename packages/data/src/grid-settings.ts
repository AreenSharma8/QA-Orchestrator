import { db, audit } from "./db.ts";
import { atLeast, type AuthUser } from "@qa/core/roles.ts";
import type { VisualViewport } from "@qa/core/types.ts";

/**
 * Cross-browser grid settings of a workspace: whether web runs also check their pages in several browsers and screen
 * sizes at once (each in its own sandbox), and which ones. Stored in app_settings under "grid".
 */
export const GRID_BROWSERS = ["chromium", "firefox", "webkit"] as const;
export const GRID_VIEWPORTS: VisualViewport[] = ["desktop", "tablet", "phone"];
export interface GridSettings { enabled: boolean; browsers: string[]; viewports: VisualViewport[]; maxPages: number; concurrency: number }
/** On by default; QA_GRID=0 turns it off for every workspace (tests, or a machine without the resources for it). */
export const gridDefault = (): GridSettings => ({ enabled: process.env.QA_GRID !== "0", browsers: [...GRID_BROWSERS], viewports: ["desktop", "phone"], maxPages: 4, concurrency: 3 });

export async function gridSettings(ws: string): Promise<GridSettings> {
  const v = (await db().query("SELECT value FROM app_settings WHERE workspace_id=$1 AND key='grid'", [ws])).rows[0]?.value as Partial<GridSettings> | undefined;
  const g = { ...gridDefault(), ...(v ?? {}) };
  return process.env.QA_GRID === "0" ? { ...g, enabled: false } : g;
}
export async function saveGridSettings(u: AuthUser, raw: Partial<GridSettings>): Promise<GridSettings> {
  if (!atLeast(u.role, "admin")) throw Object.assign(new Error("only an admin can change the cross-browser grid"), { status: 403 });
  const cur = await gridSettings(u.workspaceId);
  const browsers = raw.browsers ?? cur.browsers, viewports = raw.viewports ?? cur.viewports;
  if (!Array.isArray(browsers) || browsers.some((b) => !(GRID_BROWSERS as readonly string[]).includes(b))) throw Object.assign(new Error(`browsers: any of ${GRID_BROWSERS.join(", ")}`), { status: 400 });
  if (!Array.isArray(viewports) || viewports.some((v) => !GRID_VIEWPORTS.includes(v))) throw Object.assign(new Error(`viewports: any of ${GRID_VIEWPORTS.join(", ")}`), { status: 400 });
  const next: GridSettings = { enabled: typeof raw.enabled === "boolean" ? raw.enabled : cur.enabled, browsers: [...new Set(browsers)], viewports: [...new Set(viewports)],
    maxPages: Math.max(1, Math.min(10, Number(raw.maxPages ?? cur.maxPages) || 4)), concurrency: Math.max(1, Math.min(6, Number(raw.concurrency ?? cur.concurrency) || 3)) };
  await db().query("INSERT INTO app_settings(workspace_id, key, value) VALUES ($1,'grid',$2) ON CONFLICT (workspace_id, key) DO UPDATE SET value=EXCLUDED.value", [u.workspaceId, JSON.stringify(next)]);
  await audit(u.workspaceId, u.id, "grid.settings", { ...next });
  return next;
}
