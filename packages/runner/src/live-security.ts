import { securityCheck, zapBaseline, zapWithin } from "./websec.ts";
import { linksOf, signInFor } from "./access-checks.ts";
import fs from "node:fs";
import path from "node:path";
import { inputReflection } from "./input-security.ts";
import { writeSteady } from "@qa/core/files.ts";
import { activeFormChecks } from "./active-forms.ts";
import { serverInputChecks, type ServerInputResult } from "./server-input.ts";
import { repoSecurityFindings } from "./repo-check.ts";
import { phaseLimits, scanProfile } from "@qa/core/scan-profile.ts";
import type { LiveState } from "./live-context.ts";

/** Security: headers, cookies and traffic, the OWASP ZAP scan, and the active checks the owner allowed for this site. */
export async function securityModule(live: Pick<LiveState, "step" | "zapEarly" | "page" | "net" | "ideas" | "extendRun" | "inp" | "zapStop" | "sideStage" | "sec" | "pages" | "browser" | "defect" | "onSite" | "repoEarly">): Promise<void> {
  const { step, net, extendRun, inp, zapStop, sideStage, pages, browser, defect, onSite, repoEarly } = live;
  step(`Security check · header, cookie and traffic checks${live.zapEarly ? ", and the OWASP ZAP scan that started with the run" : ""}`);
  const tokenKeys = await (live.page?.evaluate(() => { try { return Object.keys(localStorage).filter((k) => /token|jwt|auth|session|access/i.test(k)); } catch { return []; } }) ?? Promise.resolve([] as string[])).catch(() => [] as string[]);
  const loginPost = [...net].reverse().find((n) => n.method === "POST" && /login|signin|auth/i.test(n.url));
  const limits = phaseLimits(scanProfile(inp.plan.scanProfile).name);
  let zapRes = live.zapEarly ? await zapWithin(live.zapEarly, limits.zapWaitMs, () => zapStop.abort()) : undefined;
  if (limits.zapRetryMs && zapRes && !zapRes.ran && /in time/.test(zapRes.note)) {
    // On a busy machine (browser + AI model + ZAP) the scan can starve; the browser and the model are idle now.
    if (live.ideas) await live.ideas;
    extendRun(Date.now() + 420_000);
    step("OWASP ZAP did not finish while the browser and the AI were busy; scanning again now that they are idle (up to 6 minutes)", "info");
    const tz = Date.now();
    zapRes = await zapBaseline(inp.target, inp.outDir, Math.max(120_000, Math.min(limits.zapRetryMs, inp.deadline - Date.now() - 60_000)), zapStop.signal).catch((e: Error) => ({ ran: false, note: `OWASP ZAP did not run: ${e.message}`, findings: [] }));
    sideStage("OWASP ZAP scan, second try", tz);
  }
  live.sec = await securityCheck(inp.target, inp.outDir, net, { tokenKeys, loginPostUrl: loginPost?.url }, { zap: zapRes ? Promise.resolve(zapRes) : undefined });
  // Input reflection: active testing, only with a written authorization for this site (else it says why and does nothing).
  {
    const hrefs = [...pages, ...net.filter((n) => n.type === "document").map((n) => n.url)];
    // The links a visitor sees on the home page (nav, footer), not only the pages the explorer reached.
    if (browser) hrefs.push(...(await linksOf(browser, [inp.target], { deadline: Math.min(inp.deadline - 15_000, Date.now() + 30_000) }).catch(() => [] as string[])));
    try { const m = JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { links?: { href: string }[] }[] }; for (const p of m.pages ?? []) for (const l of p.links ?? []) hrefs.push(l.href); } catch { /* no walk-through */ }
    const ir = await inputReflection(inp.target, hrefs, inp.plan.securityScope).catch((e: Error) => ({ ran: false, note: `not run: ${e.message}`, probed: [], findings: [] }));
    live.sec.findings.push(...ir.findings.map((f, i) => ({ ...f, id: `S${live.sec!.findings.length + i + 1}` })));
    // Each reflected input, SQL error and open redirect is also a defect in the registry (not only in security.json).
    for (const f of ir.findings) await defect({ kind: "check_failed", title: `${f.title} · ${f.where[0] ?? ""}`, detail: `${f.description}\nFix: ${f.solution}`, url: new URL(f.where[0] ?? "/", inp.target).toString(), verification: "confirmed", verificationNote: `a harmless marker or a quote was sent in a link parameter (CWE-${f.cwe}); the answer was read`, origin: { playbook: "security", check: `input_cwe_${f.cwe}`, element: f.where[0] ?? "" } }, false);
    live.sec.checked.push(`Input reflection (active): ${ir.note}`);
    (live.sec as typeof live.sec & { input?: typeof ir }).input = { ...ir, findings: [] };
    writeSteady(path.join(inp.outDir, "security.json"), JSON.stringify(live.sec, null, 2));
    step(`Input check · ${ir.note}`, ir.findings.length ? "fail" : "info");
    // Active forms (active-forms.ts): the site's forms submitted with test values, only with the owner's form authorization.
    {
      const af = await activeFormChecks(browser, inp.target, [...new Set([inp.target, ...hrefs.filter(onSite)])].slice(0, 40),
        inp.plan.activeForms ? { origin: inp.plan.activeForms.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms.authorizationId, expiresAt: inp.plan.activeForms.expiresAt } : undefined,
        { maxForms: 12, deadline: Math.min(inp.deadline - 15_000, Date.now() + 180_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, forms: 0, skipped: 0, submissions: 0, findings: [] }));
      // Signed in as account A too: forms behind the sign-in are only reachable this way.
      const signedState = inp.plan.activeForms && inp.credentials
        ? await signInFor(browser, inp.target, { email: inp.credentials.username, password: inp.credentials.password }).catch(() => undefined) : undefined;
      const afSigned = signedState ? await activeFormChecks(browser, inp.target, [...new Set([inp.target, ...hrefs.filter(onSite)])].slice(0, 40),
        { origin: inp.plan.activeForms!.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms!.authorizationId, expiresAt: inp.plan.activeForms!.expiresAt },
        { maxForms: 12, deadline: Math.min(inp.deadline - 15_000, Date.now() + 180_000), storageState: signedState.storageState, signedIn: true })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, forms: 0, skipped: 0, submissions: 0, findings: [] }))
        : undefined;
      // Server-side input (gap 3, server-input.ts): the form's values POSTed without the browser's checks; same authorization.
      const si = await serverInputChecks(browser, inp.target, [...new Set([inp.target, ...hrefs.filter(onSite)])].slice(0, 40),
        inp.plan.activeForms ? { origin: inp.plan.activeForms.origin, allowedHosts: [], mode: "active", authorizationId: inp.plan.activeForms.authorizationId, expiresAt: inp.plan.activeForms.expiresAt } : undefined,
        { maxForms: 12, deadline: Math.min(inp.deadline - 15_000, Date.now() + 150_000) })
        .catch((e: Error) => ({ ran: false, note: `not run: ${e.message.split("\n")[0]}`, forms: 0, skipped: 0, submissions: 0, problems: [], records: [], removed: [] }) as ServerInputResult);
      writeSteady(path.join(inp.outDir, "server-input.json"), JSON.stringify(si, null, 2));
      step(`Server-side input · ${si.note}`, si.problems.length ? "warn" : si.ran ? "pass" : "info");
      for (const p of si.problems) await defect({ kind: "check_failed", title: p.title, detail: p.detail, url: new URL(p.page, inp.target).toString(), verification: "confirmed", verificationNote: "values posted straight to the form's address (no browser checks); the server's answer was read", origin: { playbook: "input", check: `server_${p.kind}`, element: p.field ?? p.page } }, false);
      const seen = new Set<string>();
      const all = [...af.findings, ...(afSigned?.findings ?? [])].filter((f) => (seen.has(f.title) ? false : (seen.add(f.title), true)));
      writeSteady(path.join(inp.outDir, "active-forms.json"), JSON.stringify({ ...af, signedIn: afSigned ?? "not run (no sign-in)", findings: all }, null, 2));
      step(`Active forms · ${af.note}${afSigned ? `; signed in: ${afSigned.note}` : ""}`, all.length ? "fail" : "info");
      for (const f of all) await defect({ kind: "check_failed", title: f.title, detail: f.detail, url: new URL(f.page, inp.target).toString(), verification: "confirmed", verificationNote: `a form was submitted with test values (CWE-${f.cwe}); the answer was read`, origin: { playbook: "security", check: `cwe_${f.cwe}`, element: f.page } }, false);
    }
    // The code checks (dependencies with known vulnerabilities, secrets in the code) from the site's repository.
    const repo = repoEarly ? await repoEarly : undefined;
    const fromCode = repo ? repoSecurityFindings(repo) : [];
    if (fromCode.length) {
      live.sec.findings.push(...fromCode.map((f, i) => ({ ...f, id: `S${live.sec!.findings.length + i + 1}` })));
      live.sec.checked.push(`Code: ${repo!.note}`);
      writeSteady(path.join(inp.outDir, "security.json"), JSON.stringify(live.sec, null, 2));
      step(`Code · ${fromCode.length} security finding(s) from the repository: ${fromCode.slice(0, 3).map((f) => f.title).join("; ")}${fromCode.length > 3 ? "; …" : ""}`, fromCode.some((f) => f.risk === "High") ? "fail" : "warn");
    }
  }
  const hi = live.sec.findings.filter((f) => f.risk === "High").length, med = live.sec.findings.filter((f) => f.risk === "Medium").length;
  step(`Security check done: ${live.sec.findings.length} finding(s) (${hi} high, ${med} medium). ${live.sec.zap.note}`, hi ? "fail" : med ? "warn" : "pass");
}
