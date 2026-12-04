import fs from "node:fs";
import path from "node:path";
import type { Scope } from "@qa/core/types.ts";

export interface RunnerCtx {
  runDir: string;     // absolute
  repoDir?: string;   // absolute
  scope: Scope;
  baseUrl: string;
}

export function evidenceDir(ctx: RunnerCtx, tool: string): string {
  const d = path.join(ctx.runDir, "evidence", tool);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
/** Path relative to run dir, forward slashes, for evidence_refs. */
export function rel(ctx: RunnerCtx, abs: string): string {
  return path.relative(ctx.runDir, abs).split(path.sep).join("/");
}
export function slug(s: string): string {
  return s.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 60).toLowerCase() || "root";
}
