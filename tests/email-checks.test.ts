import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { checkEmailFlow, judgeMessage, actionLinkOf, linksIn, type MailMessage } from "@qa/runner/email-checks.ts";

/**
 * Gap 4: e-mail flows. A fake Mailpit-compatible inbox holds the messages a fake site sent; the site's reset link is
 * either working or broken. Nothing is sent to a real address.
 */
let inbox: MailMessage[] = [], server: http.Server, inboxUrl = "", siteUrl = "";
let linkWorks = true;
let scenario: "good" | "plain_password" | "http_link" | "none" = "good";
before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const json = (o: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/api/v1/messages") return json({ messages: inbox.map((m) => ({ ID: m.id, To: m.to.map((a) => ({ Address: a })), From: { Address: m.from }, Subject: m.subject, Created: m.created })) });
    if (u.pathname.startsWith("/api/v1/message/")) { const m = inbox.find((x) => x.id === u.pathname.split("/").pop()); return json({ Text: m?.text ?? "", HTML: m?.html ?? "" }); }
    if (u.pathname === "/reset") { res.writeHead(linkWorks ? 200 : 500, { "content-type": "text/html" }); return res.end("<h1>Reset</h1>"); }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  inboxUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  siteUrl = inboxUrl;
});
after(() => { server.close(); });

const TO = "qa-inbox@owner-test.test";
const now = () => new Date().toISOString();
function send(subject: string, text: string, html = text, from = "no-reply@127.0.0.1") {
  inbox = [{ id: `m${inbox.length + 1}`, to: [TO], from, subject, text, html, created: now() }];
}
const cfg = () => ({ apiUrl: inboxUrl, toAddress: TO });

test("judge: a clean reset e-mail has no problems; a password in the text and an http link are reported", () => {
  const base = { id: "x", to: [TO], from: "no-reply@site.test", subject: "Reset", text: "", html: "", created: now() };
  assert.equal(judgeMessage({ ...base, text: `Reset your password: https://site.test/reset?token=abc` }, { siteHost: "site.test", expectedTo: TO }).length, 0);
  assert.ok(judgeMessage({ ...base, text: "Your password: Hunter22" }, { siteHost: "site.test", expectedTo: TO }).some((p) => p.kind === "plain_password"));
  assert.ok(judgeMessage({ ...base, text: "Go to http://site.test/reset?token=abc" }, { siteHost: "site.test", expectedTo: TO }).some((p) => p.kind === "http_link"));
});

test("the action link is found by its purpose; the links of a message are unique", () => {
  assert.equal(actionLinkOf({ text: "Visit https://site.test/home and https://site.test/reset?token=abc", html: "" }), "https://site.test/reset?token=abc");
  assert.equal(linksIn({ text: "https://a.test/x https://a.test/x", html: "" }).length, 1);
});

test("a good reset flow: the message arrives, its link opens, nothing is reported", async () => {
  const since = new Date(Date.now() - 1000).toISOString();
  send("Reset your password", `Reset: ${siteUrl}/reset?token=abc`);
  linkWorks = true;
  const r = await checkEmailFlow(cfg(), { siteHost: "127.0.0.1", sinceIso: since, flow: "password reset", timeoutMs: 5000, pollMs: 100 });
  // The local fixture is plain HTTP, so the HTTPS judgement is the one expected flag; anything else is a failure.
  const unexpected = r.problems.filter((p) => p.kind !== "http_link");
  assert.equal(unexpected.length, 0, JSON.stringify(unexpected));
  assert.ok(r.problems.every((p) => p.kind === "http_link"), "only the local HTTP flag may appear");
});

test("a broken reset link is reported", async () => {
  const since = new Date(Date.now() - 1000).toISOString();
  send("Reset your password", `Reset: ${siteUrl}/reset?token=abc`);
  linkWorks = false;
  const r = await checkEmailFlow(cfg(), { siteHost: "127.0.0.1", sinceIso: since, flow: "password reset", timeoutMs: 5000, pollMs: 100 });
  assert.ok(r.problems.some((p) => p.kind === "link_broken"), JSON.stringify(r.problems));
  linkWorks = true;
});

test("a message that never arrives is reported as not received", async () => {
  inbox = [];
  const r = await checkEmailFlow(cfg(), { siteHost: "127.0.0.1", sinceIso: now(), flow: "sign-up confirmation", timeoutMs: 400, pollMs: 100 });
  assert.ok(r.problems.some((p) => p.kind === "not_received"));
});
