// Builds the runner image (qa-runner:dev, or QA_RUNNER_IMAGE) from a staged copy of the files it needs.
// Why a copy: in a OneDrive (or other cloud-synced) folder many files are reparse points, which Docker refuses in a build
// context ("invalid file request"). Copies are plain files; the copy also keeps node_modules and run output out of it.
// usage: tsx apps/cli/scripts/build-runner.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const image = process.env.QA_RUNNER_IMAGE ?? "qa-runner:dev";
// Tracked and new (not ignored) files: what the Dockerfile copies (root manifests, every workspace manifest, packages/).
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
  .split("\n").map((f) => f.trim()).filter(Boolean)
  .filter((f) => f === "package.json" || f === "package-lock.json" || f === "docker/Dockerfile.runner" || f.startsWith("packages/") || /^(apps\/[^/]+|demo-app)\/package\.json$/.test(f))
  .filter((f) => fs.existsSync(path.join(root, f)));
const ctx = fs.mkdtempSync(path.join(os.tmpdir(), "qa-runner-ctx-"));
try {
  for (const f of files) { const to = path.join(ctx, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, fs.readFileSync(path.join(root, f))); }
  console.log(`build context: ${files.length} files staged in ${ctx}`);
  const r = spawnSync("docker", ["build", "-f", path.join(ctx, "docker", "Dockerfile.runner"), "-t", image, ctx], { stdio: "inherit" });
  if (r.status !== 0) { console.error(`docker build failed (exit ${r.status})`); process.exitCode = 1; }
  else console.log(`built ${image}`);
} finally { fs.rmSync(ctx, { recursive: true, force: true }); }
