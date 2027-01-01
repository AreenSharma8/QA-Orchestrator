import { checkLinks, collectOffsite, type LinkReport } from "./external-links.ts";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";
import { apiUrlsFor, checkApiBetweenAccounts, checkBetweenAccounts, checkLogout, checkRegularAccount, checkSignedOut, linksOf, type AccessResult } from "./access-checks.ts";
import { checkRefresh, type InAppRoute } from "./refresh-check.ts";
import { checkInputs, type InputPageResult } from "./input-checks.ts";
import { checkFiles, type FilePageResult } from "./file-checks.ts";
import { removeUploads, roundTrip, type RoundTripResult, uploadAllowed } from "./file-roundtrip.ts";
import fs from "node:fs";
import { crossAccountWrite, type CrossWriteResult } from "./cross-account-writes.ts";
import { concurrentEdit, type ConcurrentResult } from "./concurrent.ts";
import { FILE_EXT } from "@qa/core/triage.ts";
import { environmentChecks, type EnvProblem } from "./environment-checks.ts";
import { checkEmailFlow, inboxReachable, triggerEmailForm, type EmailProblem } from "./email-checks.ts";
import { phaseLimits, scanProfile } from "@qa/core/scan-profile.ts";
import type { LiveState } from "./live-context.ts";

/** Functional testing after the walk-through: off-site links, inputs and files, access control, e-mail flows, requirements and the environment. */
export async function functionalModule(live: Pick<LiveState, "inp" | "step" | "defect" | "context" | "browser" | "pages" | "onSite" | "net" | "backend">, routes: Map<string, InAppRoute> = new Map()): Promise<void> {
  const { inp, step, defect, browser, pages, onSite, net, backend } = live;
  // Pages the app opens by itself (refresh-check.ts): each one opened again the way a refresh or a shared link does.
  const refresh = await checkRefresh(browser, routes, { storageState: await live.context?.storageState().catch(() => undefined), deadline: Math.min(inp.deadline - 15_000, Date.now() + 45_000) })
    .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, checked: [], broken: [], linked: [] }));
  writeSteady(path.join(inp.outDir, "refresh.json"), JSON.stringify(refresh, null, 2));
  step(`Refresh and shared links · ${refresh.note}`, refresh.broken.length ? "warn" : refresh.ran ? "pass" : "info");
  if (refresh.broken.length) await defect({ kind: "check_failed", title: `Pages break when refreshed or opened from a link: ${[...refresh.broken, ...refresh.linked].slice(0, 6).join(", ")}`, url: new URL(refresh.broken[0]!, inp.target).toString(),
    detail: `1. Use the site until the address is ${refresh.broken[0]}\n2. Refresh the page (or open that address in a new tab)\nExpected: the same page opens\nGot: HTTP 404, the host's "not found" page${refresh.linked.length ? `\nLinked from there, same answer: ${refresh.linked.join(", ")}` : ""}\nFix: make the host send every unknown address to the app's index.html (on Vercel: a rewrite in vercel.json)`,
    verification: "confirmed", verificationNote: "the app opened the page itself; opened directly twice in a new window: 404 both times", origin: { playbook: "routing", check: "refresh_404", element: "site" } }, false);
  // Off-site links (external-links.ts): the explorer never follows a link to another site; each unique one is requested
  // once here (no clicking, no cookies), so a broken GitHub, docs or "Open in …" link is reported instead of skipped.
  const found = collectOffsite(inp.outDir, new URL(inp.target).hostname);
  const budget = Math.max(15_000, Math.min(150_000, inp.deadline - Date.now()));
  const lr: LinkReport | undefined = found.length
    ? await Promise.race([checkLinks(found, { limit: Number(process.env.QA_LINK_LIMIT ?? 300) }), new Promise<undefined>((r) => setTimeout(() => r(undefined), budget))]).catch(() => undefined)
    : { ran: true, checked: 0, found: 0, limit: 0, results: [], note: "no off-site links on the inspected pages" };
  if (lr) {
    writeSteady(path.join(inp.outDir, "links.json"), JSON.stringify(lr, null, 2));
    const broken = lr.results.filter((r) => r.result === "broken");
    step(`Off-site links · ${lr.note}`, broken.length ? "warn" : "info");
    for (const b of broken) {
      const where = b.pages[0] ?? "/", t = new URL(b.url);
      await defect({ kind: "check_failed", title: `Broken link to ${t.hostname}${t.pathname === "/" ? "" : t.pathname} on ${where}`, url: new URL(where, inp.target).toString(),
        detail: `Link text: ${b.text || "(none)"}\nTarget: ${b.url}\nExpected: the linked page opens (an answer below 400)\nGot: ${b.note}${b.pages.length > 1 ? `\nAlso on: ${b.pages.slice(1, 10).join(", ")}` : ""}`,
        verification: "confirmed", verificationNote: "requested twice, same result", origin: { playbook: "link", check: "offsite_broken", element: b.url } }, false);
    }
  } else step("Off-site links · not finished within its time limit; listed as not checked", "info");
  // Input and form validation (input-checks.ts): the values a person should be refused, tried in each visible field
  // of the pages the run reached, in a fresh signed-in browser. Values are set and read, never submitted.
  if (live.context) {
    const ictx = await browser.newContext({ viewport: { width: inp.profile.width, height: inp.profile.height }, storageState: await live.context.storageState().catch(() => undefined) }).catch(() => undefined);
    // Pages the run reached, plus the same-site links on the home page (a form the explorer did not reach, e.g. a contact page).
    const homeLinks = await linksOf(browser, [inp.target], { deadline: Math.min(inp.deadline - 15_000, Date.now() + 30_000) }).catch(() => [] as string[]);
    const formUrls = [...new Set([inp.target, ...[...pages].filter(onSite), ...homeLinks.filter(onSite)])].filter((p) => !/\/(logout|signout|sign-out)\b/i.test(p)).slice(0, 12);
    const deadline = Math.min(inp.deadline - 15_000, Date.now() + 150_000);
    const results: InputPageResult[] = [], fileResults: FilePageResult[] = [], roundTrips: RoundTripResult[] = [], uploadedNames: string[] = [];
    const uploadGate = uploadAllowed(inp.plan.uploadApproval, inp.target);
    if (ictx) {
      const ipage = await ictx.newPage().catch(() => undefined);
      try {
        for (const u of formUrls) {
          if (!ipage || Date.now() > deadline) break;
          if (!(await ipage.goto(u, { waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => true, () => false))) continue;
          await ipage.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
          results.push(await checkInputs(ipage, { url: new URL(u).pathname + new URL(u).search, maxFields: 25, deadline }));
          fileResults.push(await checkFiles(ipage, { url: new URL(u).pathname + new URL(u).search }));
          // Upload round trip: only with the owner's approval for this site (file-roundtrip.ts); a separate page.
          if (uploadGate.ok && fileResults[fileResults.length - 1]!.fields) {
            const rp = await ictx.newPage().catch(() => undefined);
            if (rp) {
              const tag = `qaup-${Date.now().toString(36)}`;
              const rt = await roundTrip(rp, { url: u, origin: new URL(inp.target).origin, tag }).catch(() => undefined);
              await rp.close().catch(() => {});
              if (rt) { roundTrips.push(rt); uploadedNames.push(...rt.files.filter((f) => f.stored).map((f) => f.name)); }
            }
          }
        }
      } finally { await ictx.close().catch(() => {}); }
    }
    // Remove the files the upload checks stored, through the site's own delete control.
    let uploadRemoved: Awaited<ReturnType<typeof removeUploads>> = [];
    if (uploadedNames.length) { const rc = await browser.newContext(); uploadRemoved = await removeUploads(rc, formUrls, [...new Set(uploadedNames)]).catch(() => []); await rc.close().catch(() => {}); }
    writeSteady(path.join(inp.outDir, "inputs.json"), JSON.stringify(results, null, 2));
    writeSteady(path.join(inp.outDir, "files.json"), JSON.stringify(fileResults, null, 2));
    writeSteady(path.join(inp.outDir, "upload-roundtrip.json"), JSON.stringify({ gate: uploadGate, results: roundTrips, removed: uploadRemoved }, null, 2));
    const uploadLeft = uploadRemoved.filter((r) => !r.removed);
    step(`Upload round trip · ${uploadGate.ok ? `${roundTrips.length} form(s) exercised (integrity, wrong type, size); ${roundTrips.reduce((n, r) => n + r.problems.length, 0)} problem(s); files removed: ${uploadRemoved.filter((r) => r.removed && !r.note.startsWith("not shown")).length}${uploadLeft.length ? `, ${uploadLeft.length} to remove by hand` : ""}` : uploadGate.why}`, roundTrips.some((r) => r.problems.length) ? "warn" : uploadGate.ok ? "pass" : "info");
    for (const rt of roundTrips) for (const p of rt.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(rt.page, inp.target).toString(), verification: "confirmed", verificationNote: "a test file was sent with the owner's upload approval, then the answer and the download were read", origin: { playbook: "upload", check: p.kind, element: rt.page } }, false);
    const fileProblems = fileResults.flatMap((r) => r.problems), uploads = fileResults.reduce((n, r) => n + r.fields, 0);
    step(`Upload fields · ${uploads} upload field(s) on ${fileResults.length} page(s); nothing was chosen or sent: ${uploads === 0 ? "no upload field found" : fileProblems.length ? `${fileProblems.length} accept any kind of file` : "every field has a restriction or none is needed"}`, fileProblems.length ? "warn" : "pass");
    for (const p of fileProblems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "read from the page's upload fields (nothing chosen or sent)", origin: { playbook: "upload", check: "accept", element: p.field } }, false);
    const probes = results.reduce((n, r) => n + r.probes, 0), problems = results.flatMap((r) => r.problems);
    step(`Input & form validation · ${results.reduce((n, r) => n + r.fields, 0)} field(s) on ${results.length} page(s), ${probes} value(s) tried in the browser; nothing submitted: ${problems.length ? `${problems.length} value(s) accepted that the form should refuse` : "every value was refused or not applicable"}`, problems.length ? "warn" : "pass");
    for (const p of problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "checked in the browser: the field's validity was read after setting the value (nothing submitted)", origin: { playbook: "input", check: p.kind, element: p.field } }, false);
  }
  // Access control, signed out (access-checks.ts): account-type pages requested with no session. Only GET requests.
  if (browser) {
    const sitePaths = (() => { try { return ((JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { path: string }[] }).pages ?? []).map((p) => new URL(p.path, inp.target).toString()); } catch { return []; } })();
    // Links a visitor can see on the pages (nav, footer), not only the pages the explorer reached.
    const linkUrls = await linksOf(browser, [inp.target, ...[...pages].filter(onSite).slice(0, 14)], { deadline: Math.min(inp.deadline - 15_000, Date.now() + 60_000) }).catch(() => [] as string[]);
    const accessUrls = [...sitePaths, ...[...pages], ...linkUrls];
    const acc: AccessResult = await checkSignedOut(browser, inp.target, accessUrls, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
      .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
    writeSteady(path.join(inp.outDir, "access.json"), JSON.stringify(acc, null, 2));
    step(`Access control · ${acc.note}`, acc.problems.length ? "warn" : "pass");
    for (const p of acc.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: p.kind === "business_open" ? undefined : "confirmed", verificationNote: p.kind === "business_open" ? "a person has to say whether these pages are meant to be public" : "requested with no session; the response was read, nothing was submitted", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
    // Between accounts (needs the plan's second account): account A's session must not show account B's details.
    if (inp.credentials && inp.secondCredentials) {
      const between: AccessResult = await checkBetweenAccounts(browser, inp.target, accessUrls, { email: inp.credentials.username, password: inp.credentials.password }, { email: inp.secondCredentials.username, password: inp.secondCredentials.password }, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
      writeSteady(path.join(inp.outDir, "access-between.json"), JSON.stringify(between, null, 2));
      step(`Between accounts · ${between.note}`, between.problems.length ? "warn" : between.ran ? "pass" : "info");
      for (const p of between.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "signed in as account A; the page was read and account B's username was found in it (nothing submitted)", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
      // API between accounts (access-checks.ts): the API GETs A's pages made, asked again as B and as a stranger.
      const apiUrls = apiUrlsFor(net.map((n) => ({ url: n.url, method: n.method })), inp.target, backend());
      const apiAcc: AccessResult = await checkApiBetweenAccounts(browser, inp.target, apiUrls, { email: inp.credentials.username, password: inp.credentials.password }, { email: inp.secondCredentials.username, password: inp.secondCredentials.password }, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
      writeSteady(path.join(inp.outDir, "access-api.json"), JSON.stringify(apiAcc, null, 2));
      step(`API between accounts · ${apiAcc.note}`, apiAcc.problems.length ? "warn" : apiAcc.ran ? "pass" : "info");
      for (const p of apiAcc.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "an API URL account A used was requested again as account B and with no session; only GET, nothing written", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
    } else if (inp.credentials) step("Between accounts · not run: no second test account in the plan", "info");
    // Cross-account writes (cross-account-writes.ts): account A changes a free-text field on B's page, B checks it, A puts it back.
    // Only with the owner's approval for this site, and only when both accounts are in the plan.
    if (inp.credentials && inp.secondCredentials && inp.plan.crossAccountWrites) {
      const cw = await crossAccountWrite(browser, inp.target, accessUrls, { email: inp.credentials.username, password: inp.credentials.password }, { email: inp.secondCredentials.username, password: inp.secondCredentials.password },
        { origin: inp.plan.crossAccountWrites.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.crossAccountWrites.authorizationId, expiresAt: inp.plan.crossAccountWrites.expiresAt },
        { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, problems: [] }) as CrossWriteResult);
      writeSteady(path.join(inp.outDir, "access-writes.json"), JSON.stringify(cw, null, 2));
      step(`Cross-account writes · ${cw.note}`, cw.problems.length ? "warn" : cw.ran ? "pass" : "info");
      for (const p of cw.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(cw.page ?? "/", inp.target).toString(), verification: "confirmed", verificationNote: "account A saved a test value; account B's own page showed it; the original value was restored by A", origin: { playbook: "access", check: "cross_account_write", element: cw.page ?? "" } }, false);
    }
    // Multi-user conflicts (gap 10, concurrent.ts): two sessions of the account edit one of its own records at once.
    // Writes to the account's own free-text field (restored after), so it needs the form-submission authorization.
    if (inp.credentials && inp.plan.activeForms) {
      const cc = await concurrentEdit(browser, inp.target, accessUrls, { email: inp.credentials.username, password: inp.credentials.password },
        { origin: inp.plan.activeForms.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms.authorizationId, expiresAt: inp.plan.activeForms.expiresAt },
        { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, problems: [] }) as ConcurrentResult);
      writeSteady(path.join(inp.outDir, "concurrent.json"), JSON.stringify(cc, null, 2));
      step(`Multi-user conflicts · ${cc.note}`, cc.problems.length ? "warn" : cc.ran ? "pass" : "info");
      for (const p of cc.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "two signed-in sessions edited the same record; the final stored value was read; the original was restored", origin: { playbook: "concurrency", check: p.kind, element: p.field } }, false);
    }
    // Administrator pages as a regular account (checkRegularAccount): only when the owner said the account is a regular user.
    if (inp.credentials && inp.plan.firstAccountRegular) {
      const ra: AccessResult = await checkRegularAccount(browser, inp.target, { email: inp.credentials.username, password: inp.credentials.password }, accessUrls, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 60_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
      writeSteady(path.join(inp.outDir, "access-regular.json"), JSON.stringify(ra, null, 2));
      step(`Administrator pages · ${ra.note}`, ra.problems.length ? "warn" : ra.ran ? "pass" : "info");
      for (const p of ra.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "signed in as the regular account; the administrator page was requested and its content read", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
    }
    // Log-out (checkLogout): after the site's own log-out, the old session must stop opening account pages.
    if (inp.credentials) {
      const lo: AccessResult = await checkLogout(browser, inp.target, { email: inp.credentials.username, password: inp.credentials.password }, accessUrls, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 60_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, paths: [], problems: [] }));
      writeSteady(path.join(inp.outDir, "access-logout.json"), JSON.stringify(lo, null, 2));
      step(`Log-out · ${lo.note}`, lo.problems.length ? "warn" : lo.ran ? "pass" : "info");
      for (const p of lo.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.path, inp.target).toString(), verification: "confirmed", verificationNote: "signed out through the site's log-out link, then the old session was asked for the account pages", origin: { playbook: "access", check: p.kind, element: p.path } }, false);
    }
  }
  // Other environments (gap 9, environment-checks.ts): back/forward history and a second language and time zone. Read-only.
  if (browser) {
    const envPaths = [...new Set([inp.target, ...[...pages].filter(onSite)])].filter((u) => { try { return !FILE_EXT.test(new URL(u).pathname); } catch { return false; } }).slice(0, 6);
    const skip = !phaseLimits(scanProfile(inp.plan.scanProfile).name).environments;
    const env = skip ? { ran: false, note: "not run: a Quick scan leaves out the second language, time zone and back/forward pass (a Standard scan does it)", backForward: 0, localePages: 0, problems: [] as EnvProblem[] } : await environmentChecks(browser, live.context ?? undefined, inp.target, envPaths, { deadline: Math.min(inp.deadline - 15_000, Date.now() + 90_000) })
      .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, backForward: 0, localePages: 0, problems: [] as EnvProblem[] }));
    writeSteady(path.join(inp.outDir, "environments.json"), JSON.stringify({ ...env, pages: env.ran ? envPaths.map((u) => new URL(u).pathname) : [] }, null, 2));
    step(`Other environments · ${env.note}`, env.problems.length ? "warn" : env.ran ? "pass" : "info");
    for (const p of env.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "tried again in fresh tabs: it happened every time", origin: { playbook: "environment", check: p.kind, element: p.page } }, false);
  }
  // E-mail flows (gap 4, email-checks.ts): the site must send mail to the owner's test inbox. Needs the form authorization
  // (sign-up and reset are submitted) and the inbox in the plan. Only the test address is used; nothing reaches a person.
  if (browser && inp.plan.emailInbox && inp.plan.activeForms) {
    const inbox = inp.plan.emailInbox, results: { ran: boolean; note: string; problems: EmailProblem[] }[] = [];
    const ectx = await browser.newContext().catch(() => undefined);
    try {
      if (!(await inboxReachable(inbox))) step(`E-mail flows · not run: the test inbox at ${inbox.apiUrl} did not answer`, "info");
      else if (ectx) {
        const ep = await ectx.newPage();
        const siteHost = new URL(inp.target).hostname.replace(/^www\./, "");
        // Sign-up confirmation: create an account with the test address; then read the inbox.
        const since1 = new Date().toISOString();
        const did1 = await triggerEmailForm(ep, inp.target, ["/signup", "/register", "/sign-up", "/account/register", "/users/new", "/join"], { email: inbox.toAddress, password: `Qa!${Date.now().toString(36)}`, name: "QA Test", needPassword: true }).catch(() => undefined);
        if (did1) results.push({ ...(await checkEmailFlow(inbox, { siteHost, sinceIso: since1, flow: "sign-up confirmation", timeoutMs: 45_000 })) });
        else step("E-mail flows · no sign-up form found to trigger a confirmation e-mail", "info");
        // Password reset: ask for a reset of the same address; then read the inbox.
        const since2 = new Date().toISOString();
        const did2 = await triggerEmailForm(ep, inp.target, ["/forgot", "/forgot-password", "/password/reset", "/reset", "/account/recover", "/users/password/new"], { email: inbox.toAddress, needPassword: false }).catch(() => undefined);
        if (did2) results.push({ ...(await checkEmailFlow(inbox, { siteHost, sinceIso: since2, flow: "password reset", timeoutMs: 45_000 })) });
        else step("E-mail flows · no password-reset form found to trigger a reset e-mail", "info");
      }
    } finally { await ectx?.close().catch(() => {}); }
    writeSteady(path.join(inp.outDir, "email.json"), JSON.stringify({ inbox: inbox.apiUrl, toAddress: inbox.toAddress, results }, null, 2));
    const emProblems = results.flatMap((r) => r.problems);
    step(`E-mail flows · ${results.length ? results.map((r) => r.note).join("; ") : "no sign-up or reset form was found to trigger an e-mail"}`, emProblems.length ? "warn" : results.length ? "pass" : "info");
    for (const p of emProblems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: inp.target, verification: "confirmed", verificationNote: "a flow was triggered with the test address; the message was read from the test inbox", origin: { playbook: "email", check: p.kind, element: inbox.toAddress } }, false);
  }
}
