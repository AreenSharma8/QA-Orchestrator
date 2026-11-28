import fs from "node:fs";
import path from "node:path";
import type { StackReport } from "./types.ts";

const readJson = (p: string) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return undefined; } };

/** Detect stack from manifests only. Unsupported stacks are reported, never claimed as tested. */
export function detectStack(repoDir: string): StackReport {
  const r: StackReport = { languages: [], frameworks: [], packageManagers: [], scripts: {}, confidence: 0, evidence: [], supported: false };
  const has = (f: string) => fs.existsSync(path.join(repoDir, f));
  const pkg = has("package.json") ? readJson(path.join(repoDir, "package.json")) : undefined;
  if (pkg) {
    r.languages.push(has("tsconfig.json") ? "typescript" : "javascript");
    r.evidence.push("package.json");
    r.scripts = pkg.scripts ?? {};
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    for (const [name, label] of [["express", "express"], ["react", "react"], ["next", "next"], ["vue", "vue"], ["@nestjs/core", "nestjs"], ["fastify", "fastify"]] as const)
      if (deps[name]) { r.frameworks.push(label); r.evidence.push(`dependency:${name}`); }
    r.packageManagers.push(has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm");
    r.confidence = 0.6 + (r.frameworks.length ? 0.2 : 0) + (has("package-lock.json") || has("pnpm-lock.yaml") || has("yarn.lock") ? 0.1 : 0);
    r.supported = true;
  }
  if (has("requirements.txt") || has("pyproject.toml")) {
    r.languages.push("python");
    r.evidence.push(has("pyproject.toml") ? "pyproject.toml" : "requirements.txt");
    const txt = (has("requirements.txt") ? fs.readFileSync(path.join(repoDir, "requirements.txt"), "utf8") : "") + (has("pyproject.toml") ? fs.readFileSync(path.join(repoDir, "pyproject.toml"), "utf8") : "");
    for (const fw of ["fastapi", "flask", "django"]) if (new RegExp(fw, "i").test(txt)) r.frameworks.push(fw);
    r.packageManagers.push("pip");
    r.confidence = Math.max(r.confidence, 0.5);
    r.supported = true; // static scan only for Python in this release
  }
  for (const f of ["go.mod", "Cargo.toml", "pom.xml", "build.gradle", "Gemfile", "composer.json"])
    if (has(f)) { r.languages.push(`unsupported:${f}`); r.evidence.push(f); }
  r.confidence = Math.min(1, Number(r.confidence.toFixed(2)));
  return r;
}
