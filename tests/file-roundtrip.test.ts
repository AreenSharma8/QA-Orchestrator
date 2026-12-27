import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { judgeIntegrity, judgeStatus, judgeWrongType, removeUploads, roundTrip, uploadAllowed } from "@qa/runner/file-roundtrip.ts";

/**
 * Gap 5. Fixture: an avatar field restricted to images that nonetheless stores any file and serves it back with the
 * content type guessed from its bytes (so an HTML file is served as text/html — upload XSS). It lists uploads with a
 * Delete control, so the run can clean up. The download is served from the same origin for the byte comparison.
 */
let browser: Browser, server: http.Server, origin = "";
const files = new Map<string, Buffer>();
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const html = (b: string, status = 200) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8" }); res.end(`<!doctype html><html><body>${b}</body></html>`); };
    if (u.pathname === "/upload" && req.method === "POST") {
      // Parse a very small multipart body: find the filename and the file bytes.
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const buf = Buffer.concat(chunks); const s = buf.toString("latin1");
      const nameM = /filename="([^"]+)"/.exec(s);
      if (nameM) { const name = nameM[1]; const start = s.indexOf("\r\n\r\n", s.indexOf(name)) + 4; const end = s.lastIndexOf("\r\n--"); files.set(name, Buffer.from(s.slice(start, end), "latin1")); }
      return html(`<p>Uploaded ${nameM?.[1] ?? ""}</p>`);
    }
    if (u.pathname === "/upload") return html(`<h1>Avatar</h1><ul>${[...files.keys()].map((n) => `<li><a href="/files/${n}">${n}</a><form method="post" action="/delete?name=${encodeURIComponent(n)}"><button>Delete</button></form></li>`).join("")}</ul><form method="post" action="/upload" enctype="multipart/form-data"><input type="file" name="avatar" accept="image/png,image/jpeg"><button>Upload</button></form>`);
    if (u.pathname === "/delete" && req.method === "POST") { files.delete(u.searchParams.get("name") ?? ""); res.writeHead(302, { location: "/upload" }); return res.end(); }
    if (u.pathname.startsWith("/files/")) {
      const name = decodeURIComponent(u.pathname.slice("/files/".length)); const b = files.get(name);
      if (!b) { res.writeHead(404); return res.end(); }
      // Content type guessed from the bytes (the bug): an HTML body is served as text/html.
      const type = b.slice(0, 200).toString("latin1").toLowerCase().includes("<!doctype html") || b.slice(0, 200).toString("latin1").toLowerCase().includes("<html") || b.slice(0, 200).toString("latin1").toLowerCase().includes("<script") ? "text/html" : "application/octet-stream";
      res.writeHead(200, { "content-type": type }); return res.end(b);
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

test("the approval gate: no approval, another site, or an expired one all refuse", () => {
  const ok = { origin, approvedBy: "o@test", expiresAt: new Date(Date.now() + 864e5).toISOString() };
  assert.equal(uploadAllowed(undefined, origin + "/").ok, false);
  assert.equal(uploadAllowed(ok, "https://other.test/").ok, false);
  assert.equal(uploadAllowed({ ...ok, expiresAt: new Date(Date.now() - 1).toISOString() }, origin + "/").ok, false);
  assert.equal(uploadAllowed(ok, origin + "/x").ok, true);
});

test("judges: a changed download, an HTML file served as a page, and a server error are each reported", () => {
  assert.equal(judgeIntegrity({ page: "/u", fileName: "f", status: 200, downloaded: "different" })?.kind, "integrity");
  assert.equal(judgeIntegrity({ page: "/u", fileName: "f", status: 200, downloaded: "same" }), undefined);
  assert.equal(judgeWrongType({ page: "/u", fileName: "x.png", status: 200, stored: true, downloadType: "text/html" })?.severity, "high");
  assert.equal(judgeWrongType({ page: "/u", fileName: "x.png", status: 200, stored: true, downloadType: "image/png" }), undefined);
  assert.equal(judgeStatus({ page: "/u", kind: "oversize", status: 500 })?.kind, "server_error");
  assert.equal(judgeStatus({ page: "/u", kind: "integrity", status: 200 }), undefined);
});

test("the round trip: integrity passes, the wrong-type file is flagged as served HTML, and the big file is noted; then the uploads are removed", async () => {
  const page = await browser.newPage();
  const r = await roundTrip(page, { url: origin + "/upload", origin, tag: "qatest1" });
  assert.ok(r, "an upload form was found");
  assert.ok(r!.probes >= 3, `three probes ran: ${r!.probes}`);
  const kinds = r!.problems.map((p) => p.kind);
  assert.ok(kinds.includes("wrong_type"), "the HTML-as-image is flagged: " + JSON.stringify(r!.problems.map((p) => p.title)));
  assert.ok(!r!.problems.some((p) => p.kind === "integrity"), "the text file round-trips unchanged");
  // Clean up what was stored.
  const names = r!.files.filter((f) => f.stored).map((f) => f.name);
  const removed = await removeUploads(await browser.newContext(), [origin + "/upload"], names);
  assert.ok(removed.every((x) => x.removed), JSON.stringify(removed));
  assert.equal(files.size, 0, "every uploaded file was deleted");
  await page.close();
});
