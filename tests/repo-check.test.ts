import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Code checks from the site's repository: dependencies (OSV), committed secrets (masked), the API routes the code defines.
test("repo checks: vulnerable dependency with its fix, masked secret, routes from Next.js and Express", async () => {
  const { checkRepo, repoSecurityFindings, parseRepoUrl, nextRouteOf } = await import("@qa/runner/repo-check.ts");
  assert.deepEqual(parseRepoUrl("https://github.com/acme/shop/tree/develop"), { owner: "acme", repo: "shop", branch: "develop" });
  assert.equal(parseRepoUrl("https://gitlab.com/acme/shop"), undefined);
  assert.equal(nextRouteOf("apps/web/app/(shop)/api/orders/[id]/route.ts"), "/api/orders/:id");
  assert.equal(nextRouteOf("pages/api/health/index.js"), "/api/health");
  const key = "AKIA" + "ABCDEFGHIJKLMNOP"; // built at run time: no key-shaped string in this file
  const files: Record<string, string> = {
    "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "shop" }, "node_modules/lodash": { version: "4.17.20" }, "node_modules/react": { version: "18.2.0" } } }),
    "app/api/health/route.ts": "export async function GET() { return Response.json({ ok: true }) }",
    "app/api/orders/[id]/route.ts": "export async function GET() {}\nexport async function DELETE() {}",
    "server/index.js": `const app = express();\napp.get("/api/products", h);\napp.post('/api/cart', h);\nconst AWS = "${key}";`,
    "tests/fixtures/keys.js": `const k = "${key}";`, // fixtures are not scanned
    "docs/openapi.yaml": "openapi: 3.0.0",
  };
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "qa-repo-"));
  try {
    const r = await checkRepo("https://github.com/acme/shop", { outDir: out, files,
      osv: async (q) => q.map((x) => (x.name === "lodash" ? [{ id: "GHSA-35jh-r3h4-6jhm", summary: "Command injection in lodash", severity: "High" as const, fixed: "4.17.21" }] : [])) });
    assert.equal(r.ran, true);
    assert.equal(r.dependencies!.packages, 2);
    assert.deepEqual(r.dependencies!.vulns.map((v) => `${v.pkg}@${v.version} ${v.id} fixed ${v.fixed}`), ["lodash@4.17.20 GHSA-35jh-r3h4-6jhm fixed 4.17.21"]);
    assert.deepEqual(r.secrets!.map((s) => `${s.kind} ${s.file}:${s.line}`), ["AWS access key server/index.js:4"]);
    assert.ok(!JSON.stringify(r).includes(key), "the secret itself is never stored");
    assert.deepEqual(r.routes!.map((x) => `${x.method} ${x.path}${x.params ? " (params)" : ""}`).sort(), ["DELETE /api/orders/:id (params)", "GET /api/health", "GET /api/orders/:id (params)", "GET /api/products", "POST /api/cart"]);
    assert.deepEqual(r.openapi, ["docs/openapi.yaml"]);
    const f = repoSecurityFindings(r);
    assert.deepEqual(f.map((x) => `${x.risk} ${x.title}`), ["High Vulnerable dependency: lodash@4.17.20", "High Secret in the code: AWS access key"]);
    assert.match(f[0].solution, /Upgrade lodash to 4\.17\.21/);
    assert.match(f[1].solution, /Revoke and rotate/);
    assert.ok(fs.existsSync(path.join(out, "repo.json")));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

test("upgrade advice: only versions later than the one in use, compared by number", async () => {
  const { laterThan } = await import("@qa/runner/repo-check.ts");
  assert.ok(laterThan("4.13.26", "4.13.9")); assert.ok(laterThan("8.21.1", "8.21.0")); assert.ok(!laterThan("5.2.8", "8.21.0"), "the fix of an older release line is no upgrade"); assert.ok(!laterThan("7.8.5", "7.8.5")); assert.ok(laterThan("10.0.0", "9.9.9"));
});
