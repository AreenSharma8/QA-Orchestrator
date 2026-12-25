/**
 * E-mail flows (gap 4): sign-up confirmation, password reset, order e-mails.
 *
 * The run reads a TEST inbox that the owner names in the plan (a Mailpit-compatible API: GET {url}/api/v1/messages and
 * GET {url}/api/v1/message/{id}). The run triggers a flow with a test address, waits for the message, then judges it.
 * Triggering a flow writes to the site (a form is sent), so it runs only with the form authorization (activeForms).
 * Nothing is sent to a real person: the address must be the owner's test inbox.
 */

import type { Page } from "playwright";

export interface MailboxConfig { apiUrl: string; token?: string; toAddress: string }
export interface MailMessage { id: string; to: string[]; from: string; subject: string; text: string; html: string; created: string }
export interface EmailProblem { title: string; detail: string; severity: "high" | "medium" | "low"; kind: "plain_password" | "http_link" | "link_broken" | "not_received" | "no_link" | "foreign_link" }

const URL_RE = /https?:\/\/[^\s"'<>)]+/g;

/** The message's links. Pure. */
export function linksIn(m: Pick<MailMessage, "text" | "html">): string[] {
  return [...new Set(`${m.text}\n${m.html}`.match(URL_RE) ?? [])];
}

/** Judges one received message against the site it came from. Pure. */
export function judgeMessage(m: MailMessage, o: { siteHost: string; expectedTo: string }): EmailProblem[] {
  const out: EmailProblem[] = [];
  const body = `${m.text}\n${m.html}`;
  // A password written out: "password: value" where the value is not a link (a link to set one is the right way).
  if (/password\s*[:=]\s*(?!https?:\/\/)\S{4,}/i.test(body))
    out.push({ kind: "plain_password", severity: "high", title: `E-mail "${m.subject}" contains a password in plain text`,
      detail: `The message to ${o.expectedTo} has a password written out in its text.\nExpected: no password in e-mail (a link to set one)\nGot: a password in the message` });
  for (const l of linksIn(m)) {
    if (l.startsWith("http://")) out.push({ kind: "http_link", severity: "medium", title: `E-mail link without HTTPS: ${l.slice(0, 80)}`,
      detail: `The message "${m.subject}" links to ${l.slice(0, 120)} over plain HTTP, so the link can be read or changed on the way.\nExpected: HTTPS links\nGot: HTTP` });
    const host = (() => { try { return new URL(l).hostname.replace(/^www\./, ""); } catch { return ""; } })();
    if (host && host !== o.siteHost && !host.endsWith(`.${o.siteHost}`))
      out.push({ kind: "foreign_link", severity: "low", title: `E-mail links to another site: ${host}`,
        detail: `The message "${m.subject}" links to ${host}. Check it is a service you use (payments, analytics) and not a stray address.` });
  }
  return out;
}

/** The action link of a confirm / reset message (the first link that carries a token-looking path or query). Pure. */
export function actionLinkOf(m: Pick<MailMessage, "text" | "html">): string | undefined {
  return linksIn(m).find((l) => /(reset|verify|confirm|activate|token|password)/i.test(l));
}

/** Messages to the test address, newest first, from a Mailpit-compatible inbox. */
export async function listMessages(cfg: MailboxConfig, fetchImpl: typeof fetch = fetch): Promise<MailMessage[]> {
  const headers: Record<string, string> = cfg.token ? { authorization: `Bearer ${cfg.token}` } : {};
  const base = cfg.apiUrl.replace(/\/$/, "");
  const list = await fetchImpl(`${base}/api/v1/messages`, { headers }).then((r) => r.json() as Promise<{ messages?: { ID: string; To?: { Address: string }[]; From?: { Address: string }; Subject?: string; Created?: string }[] }>);
  const out: MailMessage[] = [];
  for (const m of (list.messages ?? []).slice(0, 20)) {
    const full = await fetchImpl(`${base}/api/v1/message/${m.ID}`, { headers }).then((r) => r.json() as Promise<{ Text?: string; HTML?: string }>).catch(() => ({} as { Text?: string; HTML?: string }));
    out.push({ id: m.ID, to: (m.To ?? []).map((t) => t.Address), from: m.From?.Address ?? "", subject: m.Subject ?? "", text: full.Text ?? "", html: full.HTML ?? "", created: m.Created ?? "" });
  }
  return out;
}

/** Waits for a message to the test address that arrived after `sinceIso`. */
export async function waitForMessage(cfg: MailboxConfig, sinceIso: string, o: { timeoutMs?: number; fetchImpl?: typeof fetch; pollMs?: number } = {}): Promise<MailMessage | undefined> {
  const end = Date.now() + (o.timeoutMs ?? 60_000), since = Date.parse(sinceIso);
  while (Date.now() < end) {
    const msgs = await listMessages(cfg, o.fetchImpl).catch(() => [] as MailMessage[]);
    const hit = msgs.find((m) => m.to.some((t) => t.toLowerCase() === cfg.toAddress.toLowerCase()) && Date.parse(m.created) >= since - 2000);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
  }
  return undefined;
}

/** Whether the test inbox API answers. */
export async function inboxReachable(cfg: MailboxConfig, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  return fetchImpl(`${cfg.apiUrl.replace(/\/$/, "")}/api/v1/messages`, { headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {} }).then((r) => r.ok, () => false);
}

/**
 * Finds a form with an e-mail field on one of the given paths and submits it with the test address (and, when present,
 * a password and a name). Returns the page it was submitted from, or undefined when no such form was found. This WRITES.
 */
export async function triggerEmailForm(page: Page, origin: string, paths: string[], o: { email: string; password?: string; name?: string; needPassword?: boolean }): Promise<string | undefined> {
  for (const p of paths) {
    const url = new URL(p, origin).toString();
    if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
    await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
    const emailField = page.locator('input[type="email"], input[name*="email" i], input[autocomplete="email"]').filter({ visible: true }).first();
    if (!(await emailField.count())) continue;
    const pw = page.locator('input[type="password"]').filter({ visible: true }).first();
    if (o.needPassword && !(await pw.count())) continue; // sign-up needs a password field; a reset form has none
    await emailField.fill(o.email, { timeout: 4_000 }).catch(() => {});
    if (o.password && (await pw.count())) await pw.fill(o.password, { timeout: 4_000 }).catch(() => {});
    if (o.name) { const nm = page.locator('input[name*="name" i], input[autocomplete="name"]').filter({ visible: true }).first(); if (await nm.count()) await nm.fill(o.name, { timeout: 4_000 }).catch(() => {}); }
    const submit = page.locator('button[type="submit"], input[type="submit"], button:not([type])').filter({ visible: true }).first();
    if (!(await submit.count())) continue;
    await Promise.all([page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {}), submit.click({ timeout: 5_000 }).catch(() => {})]);
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    return url;
  }
  return undefined;
}

/** The whole flow: check a message arrived, judge its content, and that its action link opens. */
export async function checkEmailFlow(cfg: MailboxConfig, o: { siteHost: string; sinceIso: string; flow: string; timeoutMs?: number; fetchImpl?: typeof fetch; pollMs?: number }): Promise<{ ran: boolean; note: string; problems: EmailProblem[] }> {
  const msg = await waitForMessage(cfg, o.sinceIso, { timeoutMs: o.timeoutMs, fetchImpl: o.fetchImpl, pollMs: o.pollMs });
  if (!msg) return { ran: true, note: `${o.flow}: no message reached the test inbox within ${Math.round((o.timeoutMs ?? 60_000) / 1000)} s`, problems: [{ kind: "not_received", severity: "high", title: `${o.flow}: no e-mail arrived`, detail: `Nothing reached ${cfg.toAddress} after the ${o.flow} was triggered.\nExpected: the e-mail arrives within a minute\nGot: nothing` }] };
  const problems = judgeMessage(msg, { siteHost: o.siteHost, expectedTo: cfg.toAddress });
  const link = actionLinkOf(msg);
  if (o.flow !== "order" && !link) problems.push({ kind: "no_link", severity: "medium", title: `${o.flow}: the e-mail has no action link`, detail: `The "${msg.subject}" message has no link to confirm or reset with.\nExpected: a link\nGot: none` });
  if (link) {
    const r = await (o.fetchImpl ?? fetch)(link, { redirect: "manual" }).then((x) => x.status, () => 0);
    if (r === 0 || r >= 400) problems.push({ kind: "link_broken", severity: "high", title: `${o.flow}: the e-mail's link is broken`, detail: `The link in "${msg.subject}" answered HTTP ${r || "no answer"}.\nExpected: the link opens the confirm or reset page\nGot: an error` });
  }
  return { ran: true, note: `${o.flow}: message received ("${msg.subject}"), ${problems.length} problem(s)`, problems };
}
