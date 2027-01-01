import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Recheck } from "./verify.ts";

/**
 * Regression tests (WICE section 16): for every confirmed bug, a standalone Playwright test file with only the minimal
 * steps and the bug's own objective check. It fails while the bug exists and passes once it is fixed, and runs with
 * `npx playwright test` in any project or CI, without the QA Orchestrator. No secrets are written into it: pages behind
 * sign-in read a saved session from QA_STORAGE_STATE.
 *
 * Before a file is offered it is run once against the site: it must fail, and fail for the bug's reason (its assertion
 * messages carry the tag "QA-BUG <id>"). A file that passes, or fails for another reason, is discarded.
 */
export interface RegressionInput { id: string; title: string; origin: string; signedIn: boolean; recheck: Recheck }
export interface RegressionResult { id: string; file?: string; kept: boolean; note: string }

const q = (s: string) => JSON.stringify(s);
const rx = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The test file's code for one bug, or undefined when its check has no standalone form. */
export function specFor(b: RegressionInput): string | undefined {
  const tag = (what: string) => q(`QA-BUG ${b.id}: ${what}`);
  const head = [`// Regression test for ${b.id}: ${b.title.replace(/\n/g, " ")}`,
    `// Written by the QA Orchestrator on ${new Date().toISOString().slice(0, 10)}. It fails while the bug exists and passes once it is fixed.`,
    `// Run: npx playwright test   (QA_BASE_URL changes the site; ${b.signedIn ? "QA_STORAGE_STATE: a saved signed-in session, from storageState()" : "no sign-in needed"})`,
    `import { test, expect } from "@playwright/test";`,
    `const BASE = process.env.QA_BASE_URL ?? ${q(b.origin)};`,
    ...(b.signedIn ? [`test.use({ storageState: process.env.QA_STORAGE_STATE || undefined });`] : []), ""];
  const pathOf = (u: string) => { try { const x = new URL(u, b.origin); return x.pathname + x.search; } catch { return u; } };
  const r = b.recheck;
  let body: string | undefined;
  if (r.kind === "a11y") body = [
    `test(${q(`${b.id}: ${r.rule} on ${pathOf(r.url)}`)}, async ({ page }) => {`,
    `  await page.goto(new URL(${q(pathOf(r.url))}, BASE).toString());`,
    `  const axe = await import("axe-core"); // npm i -D axe-core`,
    `  await page.evaluate((axe as any).default?.source ?? (axe as any).source);`,
    `  const v = await page.evaluate(async () => (await (window as any).axe.run(document, { runOnly: { type: "rule", values: [${q(r.rule)}] } })).violations.length);`,
    `  expect(v, ${tag(`axe-core rule ${r.rule}`)}).toBe(0);`, `});`].join("\n");
  else if (r.kind === "gate") body = [
    `test(${q(`${b.id}: ${pathOf(r.url)} needs signing in`)}, async ({ browser }) => {`,
    `  const page = await (await browser.newContext()).newPage(); // signed out`,
    `  await page.goto(new URL(${q(pathOf(r.url))}, BASE).toString());`,
    `  const toSignIn = /\\/(login|signin|sign-in|auth)\\b/i.test(new URL(page.url()).pathname) || (await page.locator("input[type=password]").count()) > 0;`,
    `  expect(toSignIn, ${tag("a signed-out visitor is sent to sign in")}).toBe(true);`, `});`].join("\n");
  else if (r.kind === "link") body = [
    `test(${q(`${b.id}: ${new URL(r.href).hostname} link reaches a profile`)}, async ({ page }) => {`,
    `  await page.goto(BASE);`,
    `  const hrefs = await page.locator(${q(`a[href*="${new URL(r.href).hostname.replace(/^www\./, "")}"]`)}).evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));`,
    `  for (const h of hrefs) expect(new URL(h).pathname.replace(/\\/$/, ""), ${tag("the link points to the network's home page, not a profile")}).not.toBe("");`, `});`].join("\n");
  else if (r.kind === "action") body = [
    `test(${q(`${b.id}: "${r.name}" on ${pathOf(r.url)}`)}, async ({ page }) => {`,
    `  const bad: string[] = [], errors: string[] = [];`,
    `  page.on("response", (res) => { if (res.status() >= 400) bad.push(res.status() + " " + res.url()); });`,
    `  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });`,
    `  await page.goto(new URL(${q(pathOf(r.url))}, BASE).toString());`,
    `  await page.${r.role ? `getByRole(${q(r.role)}, { name: ${q(r.name)} })` : `getByText(${q(r.name)}, { exact: true })`}.first().click();`,
    `  await page.waitForLoadState("networkidle").catch(() => {});`,
    r.check === "http" ? `  expect(bad, ${tag("HTTP errors after the click")}).toEqual([]);` : `  expect(errors, ${tag("console errors after the click")}).toEqual([]);`, `});`].join("\n");
  else if (r.kind === "case") {
    const c = r.case, t = c.target ?? {};
    const open = `  const res = await page.goto(new URL(${q(c.page)}, BASE).toString());`;
    switch (c.type) {
      case "page_opens": body = [`test(${q(`${c.id}: ${c.title}`)}, async ({ page }) => {`, `  const errors: string[] = []; page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });`, open,
        `  expect(res?.status() ?? 0, ${tag("HTTP status")}).toBeLessThan(400);`, `  expect(new URL(page.url()).pathname, ${tag("not sent to sign-in")}).not.toMatch(/\\/(login|signin|sign-in)\\b/i);`,
        `  expect(errors, ${tag("console errors")}).toEqual([]);`, `});`].join("\n"); break;
      // The link is followed from its own page by its text: a fix that points it elsewhere makes the test pass.
      case "link_works": body = [`test(${q(`${c.id}: ${c.title}`)}, async ({ page }) => {`, `  await page.goto(new URL(${q(c.page)}, BASE).toString());`,
        t.text ? `  const href = (await page.getByRole("link", { name: ${q(t.text)}, exact: true }).first().getAttribute("href")) ?? ${q(pathOf(t.href ?? c.page))};` : `  const href = ${q(pathOf(t.href ?? c.page))};`,
        `  const res = await page.goto(new URL(href, page.url()).toString());`,
        `  expect(res?.status() ?? 0, ${tag("HTTP status")}).toBeLessThan(400);`, `  await expect(page.locator("h1, h2").first(), ${tag("a 'not found' page")}).not.toHaveText(/not found|404|page doesn.t exist/i);`, `});`].join("\n"); break;
      case "social_link": return specFor({ ...b, recheck: { kind: "link", href: t.href ?? "" } });
      case "contact_link": body = [`test(${q(`${c.id}: ${c.title}`)}, async ({ page }) => {`, open.replace("const res = ", ""),
        `  const hrefs = await page.locator(${q(/^tel:/i.test(t.href ?? "") ? 'a[href^="tel:"]' : 'a[href^="mailto:"]')}).evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""));`,
        `  for (const h of hrefs) expect(h, ${tag("a malformed contact link")}).toMatch(${/^tel:/i.test(t.href ?? "") ? "/^tel:\\+?[\\d\\s()-]{8,16}$/" : "/^mailto:[^@\\s]+@[^@\\s]+\\.[a-z]{2,}/i"});`, `});`].join("\n"); break;
      case "card_opens": body = [`test(${q(`${c.id}: ${c.title}`)}, async ({ page }) => {`, open.replace("const res = ", ""), `  const before = page.url();`,
        `  await page.locator(${q(`a[href$="${pathOf(t.href ?? "")}"]`)}).first().click();`, `  await expect.poll(() => page.url(), { message: ${tag("the card did not open a page")}, timeout: 10_000 }).not.toBe(before);`, `});`].join("\n"); break;
      case "form_validation": case "email_validation": body = [`test(${q(`${c.id}: ${c.title}`)}, async ({ page }) => {`, open.replace("const res = ", ""), `  const before = page.url();`,
        ...(c.type === "email_validation" && t.field ? [`  await page.locator(${q(`input${t.field}, textarea${t.field}`)}).first().fill("not-an-email");`] : []),
        `  await page.getByRole("button", { name: new RegExp(${q(`^\\s*${rx(t.submit ?? "")}\\s*$`)}, "i") }).first().click();`, `  await page.waitForTimeout(1500);`,
        `  const invalid = await page.evaluate(() => Array.from(document.querySelectorAll("input, select, textarea")).some((e) => !(e as HTMLInputElement).checkValidity()));`,
        `  const accepted = /thank|success|subscribed|sent|saved|welcome/i.test(await page.locator("[role=alert], [aria-live], [role=status]").allInnerTexts().then((t) => t.join(" ")));`,
        `  expect(accepted, ${tag("the form was accepted")}).toBe(false);`, `  expect(invalid || page.url() === before, ${tag("the form went on without asking for the fields")}).toBe(true);`, `});`].join("\n"); break;
      default: return undefined; // profile cases need the run's own account data
    }
  }
  return body ? `${head.join("\n")}${body}\n` : undefined;
}

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const require = createRequire(import.meta.url);

/**
 * Writes each bug's test, runs them all once against the site, and keeps those that fail for the bug's own reason.
 * `storageState` (the run's signed-in session) is written to a temporary file for that run only, then deleted.
 */
export async function writeRegressionTests(bugs: RegressionInput[], o: { outDir: string; storageState?: unknown; timeoutMs?: number; /** the run's sandboxed browser */ wsEndpoint?: string }): Promise<RegressionResult[]> {
  const out: RegressionResult[] = [], specs: { b: RegressionInput; name: string; code: string }[] = [];
  for (const b of bugs) { const code = specFor(b); if (!code) { out.push({ id: b.id, kept: false, note: "no standalone test for this kind of check (it needs the run's own account data)" }); continue; } specs.push({ b, name: `bug-${b.id.replace(/[^\w-]+/g, "_")}.spec.ts`, code }); }
  if (!specs.length) return out;
  // Run once from inside the repository (so @playwright/test resolves), in a temporary folder that is removed after.
  fs.mkdirSync(path.join(ROOT, ".qa"), { recursive: true });
  const work = fs.mkdtempSync(path.join(ROOT, ".qa", "regression-check-"));
  const state = o.storageState ? path.join(os.tmpdir(), `qa-state-${process.pid}-${Date.now()}.json`) : undefined;
  try {
    for (const s of specs) writeSteady(path.join(work, s.name), s.code);
    if (state) writeSteady(state, JSON.stringify(o.storageState));
    const report = path.join(work, "report.json");
    writeSteady(path.join(work, "playwright.config.ts"), `export default { testDir: ".", timeout: 30000, workers: 4, reporter: [["json", { outputFile: ${q(report)} }]], use: { headless: true${o.wsEndpoint ? `, connectOptions: { wsEndpoint: ${q(o.wsEndpoint)} }` : ""} } };\n`);
    const cli = require.resolve("@playwright/test/cli");
    await new Promise<void>((resolve) => {
      const child = spawn(process.execPath, [cli, "test", "--config", path.join(work, "playwright.config.ts")], { cwd: work, env: { ...process.env, ...(state ? { QA_STORAGE_STATE: state } : {}) }, windowsHide: true });
      const kill = setTimeout(() => child.kill(), o.timeoutMs ?? 180_000);
      child.on("close", () => { clearTimeout(kill); resolve(); });
    });
    const rep = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, "utf8")) as { suites?: { file?: string; specs?: { tests?: { results?: { status?: string; errors?: { message?: string }[]; error?: { message?: string } }[] }[] }[]; suites?: unknown[] }[] } : undefined;
    const byFile = new Map<string, { status: string; message: string }>();
    const walk = (suites: unknown[] | undefined, file?: string) => { for (const s of (suites ?? []) as { file?: string; specs?: { tests?: { results?: { status?: string; errors?: { message?: string }[]; error?: { message?: string } }[] }[] }[]; suites?: unknown[] }[]) { const f = s.file ?? file; for (const sp of s.specs ?? []) for (const t of sp.tests ?? []) for (const r of t.results ?? []) byFile.set(path.basename(f ?? ""), { status: r.status ?? "?", message: [r.error?.message, ...(r.errors ?? []).map((e) => e.message)].filter(Boolean).join(" ") }); walk(s.suites, f); } };
    walk(rep?.suites);
    fs.mkdirSync(o.outDir, { recursive: true });
    for (const s of specs) {
      const r = byFile.get(s.name), own = !!r && r.status !== "passed" && r.message.includes(`QA-BUG ${s.b.id}`);
      if (own) { const file = path.join(o.outDir, s.name); writeSteady(file, s.code); out.push({ id: s.b.id, file, kept: true, note: "fails on the site now, for the bug's own reason" }); }
      else out.push({ id: s.b.id, kept: false, note: !r ? "the test did not run" : r.status === "passed" ? "it passed when run again (the bug did not show)" : `it failed for another reason: ${r.message.replace(/\s+/g, " ").slice(0, 160)}` });
    }
  } finally { fs.rmSync(work, { recursive: true, force: true }); if (state) fs.rmSync(state, { force: true }); }
  return out;
}
