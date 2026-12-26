import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendSteady, isLocked, writeSteady } from "@qa/core/files.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-files-"));
/** Makes the next `n` writes fail as Windows does while another program holds the file. */
function lock(kind: "appendFileSync" | "writeFileSync", n: number, code = "EBUSY") {
  const real = fs[kind] as (...a: unknown[]) => void; let left = n;
  (fs as unknown as Record<string, unknown>)[kind] = (...a: unknown[]) => { if (left-- > 0) throw Object.assign(new Error(`${code}: resource busy or locked`), { code }); return real(...a); };
  return () => { (fs as unknown as Record<string, unknown>)[kind] = real; };
}
const until = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(f()); };

test("append: a locked file never throws, and every line arrives once and in order", async () => {
  const f = path.join(dir, "network.jsonl"); appendSteady(f, "1\n");
  const unlock = lock("appendFileSync", 3);
  try { appendSteady(f, "2\n"); appendSteady(f, "3\n"); await until(() => fs.readFileSync(f, "utf8") === "1\n2\n3\n"); } finally { unlock(); }
  appendSteady(f, "4\n"); assert.equal(fs.readFileSync(f, "utf8"), "1\n2\n3\n4\n");
});
test("write: a short lock is waited out; a long one is written in the background, newest content last", async () => {
  const f = path.join(dir, "defects.json");
  let unlock = lock("writeFileSync", 2, "EPERM"); try { writeSteady(f, "a"); } finally { unlock(); }
  assert.equal(fs.readFileSync(f, "utf8"), "a");
  unlock = lock("writeFileSync", 12); try { writeSteady(f, "b"); writeSteady(f, "c"); await until(() => fs.readFileSync(f, "utf8") === "c"); } finally { unlock(); }
});
test("errors that waiting cannot fix are thrown", () => {
  assert.throws(() => writeSteady(path.join(dir, "missing", "x.json"), "x"), /ENOENT/);
  assert.throws(() => appendSteady(path.join(dir, "missing", "x.json"), "x"), /ENOENT/);
  assert.equal(isLocked(new Error("x")), false);
});
