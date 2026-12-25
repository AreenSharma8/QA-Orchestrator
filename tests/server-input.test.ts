import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { acceptedWithoutRefusal, judgeDuplicate, judgeServerAnswer, messageQuality, probesFor, serverInputChecks, visibleText } from "@qa/runner/server-input.ts";

/**
 * Gap 3, server side. Fixture:
 *  /signup    accepts an empty name (bug)
 *  /quote     leaks a database error on a quote (bug); refuses over-long values with a generic "Error" (bad message)
 *  /comments  keeps every submit and lists them, each with a Delete button (duplicate bug; the run must remove its records)
 *  /contact   refuses an empty name with a helpful message; accepts valid special characters (clean)
 */
let browser: Browser, server: http.Server, origin = "";
let signups: string[] = [], comments: string[] = [];
let bio = "Bio start";
const page = (b: string) => `<!doctype html><html><body>${b}</body></html>`;
const commentsPage = () => `<ul>${comments.map((c) => `<li>${c}<form method="post" action="/comments/delete"><input type="hidden" name="text" value="${c.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"><button>Delete</button></form></li>`).join("")}</ul><form method="post" action="/comments"><input name="text" required><button>Post</button></form>`;
before(async () => {
  browser = await chromium.launch();
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    let body = ""; if (req.method === "POST") for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    const send = (h: string, status = 200) => { res.writeHead(status, { "content-type": "text/html; charset=utf-8" }); res.end(page(h)); };
    if (u.pathname === "/signup") {
      if (req.method === "POST") { signups.push(f.get("name") ?? ""); return send("<p>Welcome, account created.</p>"); }
      return send(`<form method="post" action="/signup"><input name="name" required><input name="email" type="email"><button>Join</button></form>`);
    }
    if (u.pathname === "/quote") {
      if (req.method === "POST") { const q = f.get("qty") ?? ""; if (q.includes("'")) return send("<p>You have an error in your SQL syntax near '''</p>", 500); if (q.length > 5) return send("<p>Error</p>", 400); return send("<p>Quoted.</p>"); }
      return send(`<form method="post" action="/quote"><input name="qty" maxlength="5"><button>Get quote</button></form>`);
    }
    if (u.pathname === "/comments") {
      if (req.method === "POST") comments.push(f.get("text") ?? "");
      return send(commentsPage());
    }
    if (u.pathname === "/comments/delete") {
      if (req.method === "POST") { const t = f.get("text") ?? ""; const i = comments.indexOf(t); if (i >= 0) comments.splice(i, 1); }
      res.writeHead(302, { location: "/comments" }); return res.end();
    }
    if (u.pathname === "/bio") {
      if (req.method === "POST") { bio = f.get("bio") ?? bio; return send(`<p>Saved: ${bio}</p><form method="post" action="/bio"><textarea name="bio">${bio}</textarea><button>Save</button></form>`); }
      return send(`<form method="post" action="/bio"><textarea name="bio">${bio}</textarea><button>Save</button></form>`);
    }
    if (u.pathname === "/contact") {
      if (req.method === "POST") { const n = f.get("name") ?? ""; if (!n.trim()) return send("<p>Please enter your name. It must not be left empty.</p>", 400); return send("<p>Thanks.</p>"); }
      return send(`<form method="post" action="/contact"><input name="name" required><button>Send</button></form>`);
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await browser.close(); server.close(); });

const scope = () => ({ origin, allowedHosts: [] as string[], mode: "active" as const, authorizationId: "auth-server-1", expiresAt: new Date(Date.now() + 864e5).toISOString() });
const urls = () => ["/signup", "/quote", "/comments", "/contact", "/bio"].map((p) => origin + p);

test("probes: invalid values the server must refuse, and valid ones it must accept, each carrying the tag", () => {
  const ps = probesFor({ name: "name", type: "text", required: true, maxLength: 5 }, "qa-tag");
  assert.ok(ps.some((p) => p.kind === "empty_required" && p.expect === "refused"));
  assert.ok(ps.some((p) => p.kind === "blank_spaces" && p.expect === "refused"));
  assert.ok(ps.some((p) => p.kind === "too_long" && p.expect === "refused" && p.value.startsWith("qa-tag")));
  assert.ok(ps.some((p) => p.kind === "at_limit" && p.expect === "accepted" && p.value.length === 5));
  assert.ok(ps.some((p) => p.kind === "special_chars" && p.expect === "accepted"));
  assert.ok(ps.some((p) => p.kind === "unicode" && p.expect === "accepted"));
  assert.ok(ps.some((p) => p.kind === "markup_text" && p.expect === "accepted"));
  assert.ok(probesFor({ name: "email", type: "email", required: false }, "t").some((p) => p.kind === "bad_email"));
  assert.ok(probesFor({ name: "amount", type: "number", required: false }, "t").some((p) => p.kind === "negative_number"));
  assert.ok(probesFor({ name: "x", type: "text", required: false }, "t").length <= 8);
});

test("judges: a plain success to an invalid value is accepted; a valid value that errors is a raw error; markup is not an error", () => {
  assert.equal(acceptedWithoutRefusal(200, "<p>Welcome, account created.</p>"), true);
  assert.equal(acceptedWithoutRefusal(400, "<p>Please enter your name.</p>"), false);
  const bad = { field: "name", kind: "empty_required" as const, value: "", expect: "refused" as const };
  assert.equal(judgeServerAnswer({ page: "/signup", probe: bad, status: 200, body: "<p>Welcome</p>" })?.kind, "accepted");
  const valid = { field: "name", kind: "special_chars" as const, value: "O'Brien", expect: "accepted" as const };
  assert.equal(judgeServerAnswer({ page: "/c", probe: valid, status: 200, body: "<p>Thanks</p>" }), undefined, "accepting a valid value is correct");
  assert.equal(judgeServerAnswer({ page: "/c", probe: valid, status: 500, body: "Error at Db.query (/app/db.ts:10:5)" })?.kind, "raw_error");
});

test("message quality: a refusal that names the field and says what is expected passes; a generic 'Error' is reported", () => {
  assert.equal(messageQuality("Please enter your name. It must not be left empty.", "name").ok, true);
  const generic = messageQuality("Error", "qty");
  assert.equal(generic.ok, false);
  assert.ok(generic.reasons.some((r) => /too generic/.test(r)));
  assert.ok(messageQuality("Invalid input", "email").reasons.some((r) => /names the field/.test(r) || /too generic/.test(r)));
  assert.equal(visibleText("<p>Please   enter <b>it</b></p>"), "Please enter it");
});

test("duplicate: counted across pages, not only the form's page; one submit is not a duplicate", () => {
  assert.equal(judgeDuplicate({ page: "/c", tag: "t", count: 1, pagesChecked: 4 }), undefined);
  assert.equal(judgeDuplicate({ page: "/c", tag: "t", count: 2, pagesChecked: 4 })?.kind, "duplicate");
});

test("without the owner's form authorization nothing is posted", async () => {
  const r = await serverInputChecks(browser, origin, urls(), undefined);
  assert.equal(r.ran, false);
  assert.equal(r.submissions, 0);
});

test("with authorization: accepted, raw error, bad message, duplicate found; the clean form has no problem; the records the run wrote are removed", async () => {
  const beforeComments = comments.length;
  const r = await serverInputChecks(browser, origin, urls(), scope(), { maxForms: 8 });
  assert.equal(r.ran, true, r.note);
  const kinds = r.problems.map((p) => `${p.kind}:${p.page}`);
  assert.ok(kinds.includes("accepted:/signup"), kinds.join(" | "));
  assert.ok(kinds.includes("raw_error:/quote"), kinds.join(" | "));
  assert.ok(kinds.includes("message_quality:/quote"), kinds.join(" | "));
  assert.ok(kinds.includes("duplicate:/comments"), kinds.join(" | "));
  assert.ok(!r.problems.some((p) => p.page === "/contact"), "the clean form has no problem: " + kinds.join(" | "));
  assert.equal(comments.length, beforeComments, "left in list: " + JSON.stringify(comments));
  assert.ok(r.removed.some((x) => x.removed), JSON.stringify(r.removed));
  assert.ok(r.records.length > 0);
  assert.equal(bio, "Bio start", "an edit form is put back to its original value, so no test value stays on the page");
});
