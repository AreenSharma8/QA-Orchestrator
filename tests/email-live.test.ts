import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { checkEmailFlow, inboxReachable, listMessages } from "@qa/runner/email-checks.ts";

/**
 * Gap 4, against the real Mailpit inbox in docker-compose (SMTP 127.0.0.1:1025, API 127.0.0.1:8025). The test sends a
 * real reset e-mail over SMTP, then confirms the check reads it from the inbox API and that its link is followed.
 * Skips itself when Mailpit is not running, so CI without it does not fail.
 */
const INBOX = { apiUrl: "http://127.0.0.1:8025", toAddress: `qa-reset-${Date.now().toString(36)}@qa-test.local` };
// Checked once, now, so the skip flags below are correct (a test's skip is evaluated when the test is defined).
const up = await inboxReachable(INBOX).catch(() => false);

/** Minimal SMTP send (no dependency): enough for Mailpit, which accepts any sender and recipient. */
function smtpSend(from: string, to: string, subject: string, body: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(1025, "127.0.0.1");
    const steps = [`EHLO qa.test`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, "DATA", `Subject: ${subject}\r\nFrom: ${from}\r\nTo: ${to}\r\n\r\n${body}\r\n.`, "QUIT"];
    let i = 0;
    sock.setEncoding("utf8");
    sock.on("data", () => { if (i < steps.length) sock.write(steps[i++] + "\r\n"); else { sock.end(); resolve(); } });
    sock.on("error", reject);
    sock.on("end", resolve);
    setTimeout(() => { sock.destroy(); reject(new Error("smtp timeout")); }, 8000);
  });
}

test("the inbox is reachable, or the live e-mail test is skipped", { skip: !up && "Mailpit not running (docker compose up -d mailpit)" }, async () => {
  assert.equal(await inboxReachable(INBOX), true);
});

test("a real reset e-mail is read from Mailpit and its link is followed", { skip: !up && "Mailpit not running" }, async () => {
  // A link on the same host the check treats as the site (the Mailpit web UI answers 200 on any path's root).
  const link = "http://127.0.0.1:8025/view/reset?token=abc123";
  const since = new Date(Date.now() - 1000).toISOString();
  await smtpSend("no-reply@shop.test", INBOX.toAddress, "Reset your password", `Hello,\nReset your password here: ${link}\nThanks.`);
  // The message is in the inbox.
  const r = await checkEmailFlow(INBOX, { siteHost: "127.0.0.1", sinceIso: since, flow: "password reset", timeoutMs: 15_000, pollMs: 500 });
  assert.equal(r.ran, true, r.note);
  assert.ok(!r.problems.some((p) => p.kind === "not_received"), "the message arrived: " + r.note);
  assert.ok(!r.problems.some((p) => p.kind === "no_link"), "the reset link was found");
  const msgs = await listMessages(INBOX);
  assert.ok(msgs.some((m) => m.to.includes(INBOX.toAddress)), "the message is addressed to the test address");
});
