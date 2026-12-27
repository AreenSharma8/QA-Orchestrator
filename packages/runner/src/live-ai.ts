import { aiPhaseBudget, phaseLimits, scanProfile } from "@qa/core/scan-profile.ts";
import { AgentUnavailable, agentModel, hintOf, runGoalWithWorkflows, type AgentGoal, type AgentReport } from "./agent.ts";
import { TESTER_BUDGET_MS, looksLikeSteps } from "./live-shared.ts";
import { sawBlankPage } from "./blank-view.ts";
import fs from "node:fs";
import path from "node:path";
import { aiSuggestions } from "./uireview.ts";
import type { LiveState } from "./live-context.ts";

/** The AI phase: the tester's messages, the planned checks and quests, within the AI's own time budget. */
export async function aiPhase(live: Pick<LiveState, "inp" | "model" | "agent" | "checkpoint" | "step" | "actx" | "moduleStat" | "followed" | "extendRun" | "phase" | "loginGap" | "open" | "page" | "login" | "loginFormMissing" | "defect" | "exploreSignedIn" | "defects" | "chk" | "journeyGap" | "questPlanning" | "uiPages" | "ideas" | "secrets" | "sideStage" | "unfollowed"> & { agent: AgentReport }): Promise<void> {
  const { inp, model, agent, checkpoint, step, actx, moduleStat, extendRun, phase, open, loginFormMissing, defect, defects, chk, uiPages, secrets, sideStage } = live;
  // The AI phase's budget (core/scan-profile.ts aiPhaseBudget) starts now and covers everything the AI does here:
  // the fallback login and journey tasks, the planned checks and the quests. Your own chat messages are exempt.
  const aiBudget = aiPhaseBudget(scanProfile(inp.plan.scanProfile).name), aiEnd = Date.now() + aiBudget.phaseMs;
  const aiLeft = () => aiEnd - Date.now();
  const agentOk = () => !!model && !(agent!.note ?? "").startsWith("AI agent unavailable");
  let stop = false;
  const runOne = async (g: AgentGoal) => {
    if (stop || !agentOk()) return undefined;
    await checkpoint();
    const mine = g.origin === "user" || g.id.startsWith("G-tester"); // the tester's own messages are not cut short
    if (!mine) {
      if (aiLeft() < 10_000) { step(`AI ${g.kind === "task" ? "task" : "check"} not run: the AI phase's ${Math.round(aiBudget.phaseMs / 1000)} s budget is used (QA_AI_PHASE_S): ${g.text.slice(0, 80)}`, "info"); return undefined; }
      actx.deadline = Math.min(actx.deadline > Date.now() ? actx.deadline : inp.deadline, aiEnd); // never past the phase's end
    }
    step(g.id.startsWith("G-tester") ? `AI is now following your message${g.text.includes(" Then: ") ? "s" : ""}` : `AI ${g.kind === "task" ? "task" : "check"}: ${g.text}`);
    try { const r = await runGoalWithWorkflows(actx, g); agent!.goals.push(r); moduleStat("functional", { "AI tasks and checks done": agent!.goals.length }); return r; }
    catch (e) { if (e instanceof AgentUnavailable) { agent!.note = `AI agent unavailable: ${e.message}`; step(agent!.note, "warn"); stop = true; return undefined; } throw e; }
  };
  /** A task's result is decided by a fixed check, not by the model: "done" must be confirmed, and a task that ran out of steps still counts if the check passes. */
  const confirmTask = async (r: Awaited<ReturnType<typeof runOne>>, check: () => Promise<boolean>, what: string) => {
    if (!r) return false;
    const ok = await check().catch(() => false);
    if (r.outcome !== "done") {
      if (ok) { r.reason = `${what} confirmed by a fixed check (the agent did not say done: ${r.reason})`; r.outcome = "done"; step(`AI task reached its goal, confirmed by a fixed check: ${what}`, "pass"); return true; }
      step(`AI task not completed (${r.outcome}): ${r.reason}`, "warn"); return false;
    }
    if (!ok) { r.outcome = "gave_up"; r.reason = `the agent said done, but ${what} could not be confirmed`; }
    step(ok ? `AI task done and confirmed: ${what}` : `AI task claimed done, not confirmed: ${what}`, ok ? "pass" : "warn");
    return ok;
  };
  /**
   * The tester's chat messages are instructions: everything not yet carried out becomes one task (in the order sent)
   * and runs now. A newer message ends it and the newer batch runs instead. Returns true when any ran.
   */
  let tookOver = false;
  /** What the AI is told about orders: only Cash on Delivery, and only when the run allows it. */
  const orderRule = inp.plan.allowPlaceOrder ? "If the steps ask to place the order, choose Cash on Delivery first, then click Place Order; never pay by card or UPI." : "Never place an order or pay.";
  const followTester = async (): Promise<boolean> => {
    if (!actx.hints || stop || !agentOk()) return false;
    let ran = false;
    for (let round = 0; round < 12; round++) {
      const all = (await actx.hints()).map(hintOf);
      if (all.length <= live.followed) break;
      const fresh = all.slice(live.followed), earlier = all.slice(Math.max(0, live.followed - 3), live.followed);
      live.followed = all.length; ran = tookOver = true;
      extendRun(Date.now() + TESTER_BUDGET_MS + 240_000); // room for the instructions, then security and the report
      actx.deadline = Math.max(actx.deadline, Math.min(inp.deadline - 180_000, Date.now() + TESTER_BUDGET_MS));
      phase("act");
      const text = `Do what the tester asks${fresh.length > 1 ? ", in this order" : ""}: ${fresh.map((h) => h.text.trim()).join(" Then: ")}${earlier.length ? ` (Earlier messages, for context only: ${earlier.map((h) => h.text.trim()).join(" / ")})` : ""}. ${orderRule} Finish with done when it is done.`;
      const r = await runOne({ id: `G-tester-${live.followed}`, kind: "task", origin: "user", text, instruction: fresh.length === 1 ? fresh[0].text.trim() : undefined });
      if (!r) break;
      if (r.outcome === "replaced") { step("Newer messages came in; the AI follows those instead", "info"); continue; }
      step(r.outcome === "done" ? `Your instructions are done${r.reason ? `: ${r.reason}` : ""}` : `The AI could not finish your instructions (${r.outcome.replace("_", " ")}): ${r.reason}`, r.outcome === "done" ? "pass" : "warn");
    }
    return ran;
  };
  let aiLogin = false;
  if (agentOk()) {
    agent.used = true;
    await followTester(); // messages sent while the fixed steps ran
    if (live.loginGap && inp.credentials) {
      await open(inp.target, "Back to the start page for the AI login");
      const before = live.page!.url();
      const r = await runOne({ id: "G-login", kind: "task", origin: "fallback", text: "Log in with the test account: open the login form if needed, fill it with {{username}} and {{password}} and submit it." });
      aiLogin = await confirmTask(r, async () => { await live.page!.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {}); return !(await live.page!.locator("input[type=password]").isVisible().catch(() => false)) && live.page!.url() !== before; }, "signed in (password field gone)");
      if (aiLogin) live.login = "passed";
      else if (!(await live.page!.locator("input[type=password]").count().catch(() => 0))) await loginFormMissing(true);
    } else if (live.loginGap) {
      await open(inp.target, "Back to the start page to find the login form");
      const r = await runOne({ id: "G-login-form", kind: "task", origin: "fallback", text: "Find and open the page with the login form (email or username and password). Do not fill it or submit it." });
      const found = await confirmTask(r, async () => live.page!.locator("input[type=password]").first().isVisible(), "login form shown (password field visible)");
      if (found) step(`Login form found by the AI agent at ${new URL(live.page!.url()).pathname}`, "pass"); else await loginFormMissing(true);
    }
    // Order under the time budget: the user's own expectation first, then the journey fallback, then the AI-planned checks.
    const verify = async (g: AgentGoal) => {
      if (stop) return;
      await followTester();
      if (tookOver && g.origin === "plan") return; // the tester is directing the AI: its own checks are skipped
      phase("verify");
      await open(inp.target, `Back to the start page for the check "${g.text.slice(0, 60)}"`);
      let r = await runOne(g); if (!r) return;
      if (r.outcome === "fail" && sawBlankPage(r.reason)) { // the page had not appeared yet: looked at again, and never judged from an empty view
        await open(inp.target, "The AI saw an empty page: opening it again"); await live.page!.waitForTimeout(2000);
        r = await runOne(g); if (!r) return;
        if (r.outcome === "fail" && sawBlankPage(r.reason)) { step(`AI check not judged: "${g.text}" (the page view stayed empty)`, "warn"); return; }
      }
      if (r.outcome === "replaced") { step(`AI check stopped: you sent new instructions`, "info"); await followTester(); return; }
      step(`AI check ${r.outcome}: "${g.text}" — ${r.reason}`, r.outcome === "pass" ? "pass" : r.outcome === "fail" ? "fail" : "warn");
      if (r.outcome === "fail") {
        const h = r.evidenceIndex ? await live.page!.locator(`[data-qa-i="${r.evidenceIndex}"]`).first().elementHandle().catch(() => null) : null;
        await defect({ kind: "expectation_failed", source: "ai", title: `${g.origin === "user" ? "Expectation" : "AI check"} not met: ${g.text.slice(0, 100)}`, detail: `${r.reason} (verdict by ${model}; review before filing)` }, true, h);
      }
    };
    /**
     * One quest in the fixed loop: RESET (its start route, a clean error log), the agent's PERCEIVE / DECIDE / ACT /
     * VERIFY steps within the quest's own budget, then server or script errors it caused are attached as bugs (they
     * were logged as defects the moment they happened, without asking the AI), and the page it ended on gets an
     * axe-core pass when nothing has audited it yet.
     */
    const auditedRoutes = new Set<string>();
    try { const m = JSON.parse(fs.readFileSync(path.join(inp.outDir, "explore", "site-map.json"), "utf8")) as { pages?: { path: string; a11y?: { error?: string } }[] }; for (const p of m.pages ?? []) if (p.a11y && !p.a11y.error) auditedRoutes.add(p.path); } catch { /* none */ }
    const runQuest = async (q: NonNullable<AgentReport["quests"]>[number], phaseLeftMs = Infinity) => {
      if (stop) return;
      if (q.requiresAuth && live.login !== "passed" && !live.exploreSignedIn) { q.outcome = "blocked"; q.reason = "it needs a signed-in account and this run is not signed in"; step(`Quest ${q.id} blocked: ${q.reason}`, "info"); return; }
      phase("verify");
      await open(new URL(q.startPath, inp.target).toString(), `Quest ${q.id}: start at ${q.startPath}`);
      const d0 = defects.length;
      // Each quest has its own time slice (QA_QUEST_BUDGET_S, default 120 s) within the run's limit: the agent's
      // shared budget was set at the start of the run and may be spent by the time quests run.
      actx.deadline = Math.min(inp.deadline, Date.now() + Math.min(Number(process.env.QA_QUEST_BUDGET_S ?? 120) * 1000, phaseLeftMs));
      const r = await runOne({ id: q.id, kind: q.kind === "check" ? "verify" : "task", origin: "quest", text: q.goal, maxSteps: q.maxSteps, successCriteria: q.successCriteria });
      if (!r) { q.outcome = "not run"; q.reason = "the AI agent is unavailable"; return; }
      if (r.outcome === "replaced") { q.outcome = "replaced"; q.reason = "you sent new instructions"; await followTester(); return; }
      q.outcome = r.outcome; q.reason = r.reason; q.endPath = new URL(live.page!.url()).pathname;
      q.bugs = defects.slice(d0).filter((d) => ["http_5xx", "page_error", "request_failed"].includes(d.kind)).map((d) => d.title).slice(0, 10);
      if (r.outcome === "fail") {
        const h = r.evidenceIndex ? await live.page!.locator(`[data-qa-i="${r.evidenceIndex}"]`).first().elementHandle().catch(() => null) : null;
        await defect({ kind: "expectation_failed", source: "ai", title: `AI quest not met: ${q.goal.slice(0, 100)}`, detail: `${r.reason}\nSuccess criteria: ${q.successCriteria}\n(verdict by ${model}; review before filing)` }, true, h);
      }
      step(`Quest ${q.id} ${r.outcome.replace("_", " ")}: "${q.goal}" — ${r.reason}${q.bugs.length ? `; ${q.bugs.length} bug(s) logged automatically while it ran` : ""}`, r.outcome === "pass" || r.outcome === "done" ? "pass" : r.outcome === "fail" ? "fail" : "warn");
      // Deterministic audit of where the quest ended, once per route.
      if (chk.a11y && q.endPath && !auditedRoutes.has(q.endPath)) {
        auditedRoutes.add(q.endPath); q.audited = true;
        const { runAxe } = await import("./explore/a11y.ts");
        const ax = await runAxe(live.page!).catch(() => undefined);
        for (const v of ax?.violations ?? []) await defect({ kind: "check_failed", title: `Accessibility: ${v.rule} on ${q.endPath}`, detail: `${v.nodes.length} element(s) break ${v.rule} (${v.impact}): ${v.help}\nFound on the page quest ${q.id} reached.`, origin: { playbook: "a11y", check: v.rule, impact: v.impact } }, false);
      }
    };
    if (inp.plan.expected && looksLikeSteps(inp.plan.expected)) {
      // Written as steps to carry out: a task (text-only steps, no verdict) rather than a pass/fail check.
      phase("act");
      await open(inp.target, "Back to the start page for your steps");
      const r = await runOne({ id: "G-user-steps", kind: "task", origin: "user", text: `Follow the tester's steps: ${inp.plan.expected.replace(/\s*\n\s*/g, " / ")}. ${orderRule} Finish with done when the steps are done.` });
      if (r?.outcome === "replaced") await followTester();
      else if (r) step(r.outcome === "done" ? `Your steps are done: ${r.reason}` : `The AI could not finish your steps (${r.outcome.replace("_", " ")}): ${r.reason}`, r.outcome === "done" ? "pass" : "warn");
    } else if (inp.plan.expected) await verify({ id: "G-user", kind: "verify", origin: "user", text: inp.plan.expected });
    if (!stop && inp.plan.flows.includes("journey") && (live.journeyGap || aiLogin) && (live.login === "passed" || !inp.credentials)) {
      phase("act");
      await open(inp.target, "Back to the start page");
      const r = await runOne({ id: "G-journey", kind: "task", origin: "fallback", text: "Open any product, choose a size if one is required, add it to the cart, then open the cart page. Do not check out." });
      if (r?.outcome === "replaced") await followTester();
      else await confirmTask(r, async () => /cart|basket|bag/i.test(live.page!.url()) || await live.page!.getByText(/total|subtotal/i).first().isVisible(), "cart page with a total");
    }
    // The AI phase has its own budget (core/scan-profile.ts aiPhaseBudget): checks and quests that do not fit are
    // listed as not run for lack of time; the run goes on to security, SEO and the report instead of waiting.
    for (const [i, t] of agent.plannedChecks.entries()) {
      await followTester();
      if (tookOver) { step(`Skipped the AI's own ${agent.plannedChecks.length - i} remaining check(s): you are directing the AI`, "info"); break; }
      if (aiLeft() < 15_000) { step(`AI checks · ${agent.plannedChecks.length - i} not run: the AI phase's ${Math.round(aiBudget.phaseMs / 1000)} s budget is used (QA_AI_PHASE_S)`, "info"); break; }
      actx.deadline = Math.min(inp.deadline, Date.now() + Math.min(aiBudget.checkMs, aiLeft()));
      await verify({ id: `G-plan-${i + 1}`, kind: "verify", origin: "plan", text: t });
    }
    if (live.questPlanning) await live.questPlanning;
    for (const [i, q] of (agent.quests ?? []).entries()) {
      await followTester();
      if (tookOver) { step(`Skipped the AI's ${(agent.quests ?? []).length - i} remaining quest(s): you are directing the AI`, "info"); break; }
      if (aiLeft() < 20_000) {
        for (const rest of (agent.quests ?? []).slice(i)) { rest.outcome = "not run"; rest.reason = "the AI phase's time budget was used"; }
        step(`Quests · ${(agent.quests ?? []).length - i} not run: the AI phase's time budget is used`, "info"); break;
      }
      await runQuest(q, aiLeft());
    }
    await followTester();
  } else {
    if (live.loginGap || live.journeyGap || inp.plan.expected) step(`AI goals skipped: ${agent.note ?? "agent unavailable"}`, "info");
    if (live.loginGap && !defects.some((d) => d.title === "Login form not found")) await loginFormMissing(false);
  }

  // ---- UI review: the vision model's ideas for the pages reviewed above, in the background (it works from saved
  // screenshots and never uses the browser); the Visual & responsive phase waits for them ----
  if (uiPages.length && agentModel() && !(agent?.note ?? "").startsWith("AI agent unavailable")) {
    const until = Math.min(inp.deadline - 60_000, Date.now() + phaseLimits(scanProfile(inp.plan.scanProfile).name).ideasMs), ti = Date.now(), ag = agent;
    if (Date.now() < until) {
      step(`UI review · asking ${agentModel()} for improvement ideas on ${uiPages.length} page(s)} in the background (the Visual & responsive module uses them)`);
      live.ideas = (async () => {
        let n = 0;
        for (const p of uiPages) { if (Date.now() > until) break; const before = p.suggestions.length; await aiSuggestions(p, inp.outDir, secrets, until, { log: (ag.aiCalls ??= []), onAi: (e) => inp.emit({ type: "ai", ...e }) }); n += p.suggestions.length - before; }
        step(`UI review · ${n} AI suggestion(s) added (marked "AI suggestion, review" in the report)`, "info");
      })().catch(() => {}).finally(() => sideStage("UI review ideas (AI)", ti));
    }
  }

  await followTester(); // messages sent while the AI checks finished
  if (inp.hints) {
    const all = (await actx.hints!().catch(() => [])).map(hintOf);
    live.unfollowed = all.slice(live.followed).map((h) => h.text);
    if (live.unfollowed.length) step(`Not carried out: ${live.unfollowed.length} message(s) came in when the AI could no longer act (${live.unfollowed.map((x) => `"${x.slice(0, 60)}"`).join(", ")}). Type "rerun" in the chat to start a new run that does them.`, "warn");
  }
}
