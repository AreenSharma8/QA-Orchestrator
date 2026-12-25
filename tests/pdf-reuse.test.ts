import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A saved run PDF is rebuilt when it is missing or older than the run's data; otherwise it is sent as it is.
test("saved PDF is rebuilt when missing or older than the run's data", async () => {
  const { savedPdfIsFresh } = await import("@qa/reports/pdf.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-pdf-reuse-"));
  try {
    const pdf = path.join(dir, "reports", "r.pdf");
    assert.equal(await savedPdfIsFresh(pdf, dir, "ws", "sid"), false, "no saved PDF yet");
    fs.mkdirSync(path.dirname(pdf)); fs.writeFileSync(pdf, "%PDF");
    const old = new Date(Date.now() - 60_000); fs.utimesSync(pdf, old, old);
    fs.writeFileSync(path.join(dir, "registry.json"), "{}"); // the run's data changed after the PDF was made
    assert.equal(await savedPdfIsFresh(pdf, dir, "ws", "sid"), false, "data newer than the PDF");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
