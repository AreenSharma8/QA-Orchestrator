# Architecture notes (Phase 0 audit, read-only)

Audit of commit `2e60d12`. No code was changed for this document. Line numbers are approximate and refer to that commit.

## 1. Two ways a run happens today

The repository has **two separate run engines** that share helpers but not a core loop.

| | Web run ("live run") | CLI pipeline run |
|---|---|---|
| Started by | Web app: session intake, then Start (`apps/api/src/intake.ts`), queued (`packages/data/src/runs.ts`), executed by the worker (`apps/worker/src/jobs.ts` `processRun` → `execute`) | `qa run` / `qa pr` (`apps/cli/src/cli.ts`) → `runPipeline` (`packages/pipeline/src/pipeline.ts`) |
| Browser engine | `liveRun` in `packages/runner/src/live-run.ts` (~870 lines): one Chromium page, CDP screencast, HAR | Fixed tool catalog (`packages/pipeline/src/plan.ts`), each tool in a sandbox (`packages/runner/src/executor.ts`): `playwright_browser` (`runners/playwright.ts`), `api_checks`, `static_scan`, `security_baseline`, `visual_grid`, `project_scripts` |
| What it tests | A **scripted sequence** chosen by the plan's flows: `public`, `auth`, `journey`, `security`; then AI goals | Routes, workflows and API checks **written in a config file** (`QaConfig`, `packages/core/src/types.ts`), or an approved catalog |
| LLM role | Plans up to 3 extra checks, drives tasks and checks step by step, writes a summary, suggests UI improvements | Optionally orders catalog tools, heals broken locators, writes a summary |
| Results | `defects.json`, `network.json`, HAR, steps in the session row, PDF, Jira drafts, cross-browser grid | `findings.json`, `score.json`, `report.html` / `.pdf`, history store |

A third flow, **discovery** (`qa discover`, `packages/runner/src/discovery/discover.ts`), crawls a site into an `Inventory`, which `qa catalog generate` (`packages/core/src/catalog/generate.ts`) turns into fixed test cases.

## 2. The web run step by step (`live-run.ts`)

1. **Setup** (lines ~97-220): launch Chromium (visible with `QA_WEB_WATCH=1`), context with HAR and tracing, a route handler that blocks private hosts and top-level navigation off the site. Listeners record every request (with scrubbed payloads), console errors and page errors. 5xx, 4xx and failed requests, console errors and uncaught exceptions become **defects** automatically (`defect()`, ~line 145). A CDP screencast streams frames to the UI.
2. **Open the target** (`open()`, ~line 224): `gotoResilient`, step log, slow-page defect, visible error UI scan.
3. **Plan** (~line 430): if a model is configured, `planChecks` (in the background) asks it for up to 3 read-only checks from a snapshot of the start page.
4. **Public pages** (~line 505): scroll the home page, UI review, then open **up to 4** on-site links collected from `a[href]` (a `slice(0, 4)` cap).
5. **Auth** (~line 525): find a password field (fixed selectors, a login-link regex, then a guessed `/login`); log in with the vault account; optionally sign up first or when the site says the account does not exist. Text matching is English regexes (`NOT_REGISTERED`, `WRONG_PASSWORD`, "create account", ...).
6. **Shopping journey** (~line 623): **e-commerce-specific selectors in the core**: `a[href*=product]`, size buttons, `add to cart`, `a[href*=cart]`, a visible "total". Stops at the cart.
7. **AI tasks and checks** (~line 654): tester chat messages become tasks; a fallback AI login or journey if the fixed rules failed; then the user's expectation and the AI-planned checks as **verify** goals (the model returns a verdict).
8. **UI review and security** (~line 760): vision-model suggestions per reviewed page; passive security headers plus optional OWASP ZAP.
9. **Report** (~line 806): optional model summary, final screenshot, panels per defect, HAR scrubbed, `defects.json` / `network.json` written.
10. **After the run** (worker, `jobs.ts`): steps and defects indexed in Postgres, the **cross-browser grid** (`packages/runner/src/grid-run.ts`) captures the visited pages in each browser x size in its own sandbox, and alerts are evaluated for scheduled runs.

The run's time limit (`QA_WEB_RUN_LIMIT_S`) ends with a report (`TimeUp`).

## 3. Main modules

| Module | What it does |
|---|---|
| `apps/api` | Fastify API: auth, sign-up, workspaces, vault, intake (probe → questions → plan), chat, runs and SSE live stream, schedules and alerts, grid settings, Jira, PDFs |
| `apps/worker/src/jobs.ts` | Run processor: state machine transitions, retries, recovery, secrets registration, `liveRun`, grid, alert evaluation |
| `apps/web` | Next.js UI: workspace (chat, live browser and grid, network inspector, bug drafts), history, exports, settings |
| `apps/cli/src/cli.ts` | `run`, `pr`, `discover`, `catalog`, `visual approve`, `browsers`, `serve`, `worker` |
| `packages/runner/src/live-run.ts` | The web run (above) |
| `packages/runner/src/agent.ts` | The AI agent: `observe` (element list), `runGoal` (step loop), `planChecks`, `summarize`, `verdictOnly`, `resolveFill`, `resolveElement` |
| `packages/runner/src/resilient.ts` | `gotoResilient`, `clickResilient`, `fillResilient` |
| `packages/runner/src/discovery/` | Crawler (`discover.ts`) and an in-page DOM inspector (`inspect.ts`: forms, fields, buttons, links, variants, totals, cart count, payment options) |
| `packages/runner/src/runners/` | CLI tools: config-driven Playwright workflows with deterministic assertions, API checks, static scan, security, visual grid |
| `packages/runner/src/grid-run.ts`, `browsers/targets.ts`, `isolation/` | Cross-browser grid, browser targets, sandboxes (local / Docker / microVM stub) |
| `packages/core` | Types, scope, **action policy** (`policy.ts`), guardrails, redaction, scoring, fingerprints, catalogs, impact mapping, monitoring rules |
| `packages/data` | Postgres migrations and stores (runs, events, steps, defects, vault, AI decision cache, schedules, alerts), Redis queue and live bus, evidence storage |
| `packages/ai/src/client.ts` | OpenAI-compatible client: vision / fast tiers, JSON-schema output, streaming, free-tier quota, refusal handling |
| `packages/reports` | Jira drafts and export, HTML and PDF reports |

## 4. How the LLM is called and what it is trusted with

All calls go through `chatJson` / `chatStream` (`packages/ai/src/client.ts`). Text-only calls use the fast tier if configured; calls with images use the vision tier. Every call is logged (`AiCall`: kind, ms, images, model). Quota and refusals are handled there.

| Call | Where | Trusted with | Checked by code |
|---|---|---|---|
| Agent step (`runGoal`) | `agent.ts` ~line 270 | Chooses the next action from a numbered element list (`click`, `fill`, `hover`, `scroll`, `goto`, `done`, `verdict`, `give_up`) | Action policy (`decide`), element must resolve to a listed element, fill values restricted (`{{placeholders}}`, no literal passwords, payment fields refused), goto same-site, step/invalid/time limits |
| Task "done" | `live-run.ts` `confirmTask` | Says a task is finished | **Confirmed by a fixed check** for the built-in tasks (login, journey). Tester instructions are not independently confirmed. |
| **Verify verdict** | `agent.ts` verdict branch, `verdictOnly` | **Decides pass / fail / unclear for a check**, from page text and a screenshot | Only the wording is normalised. **No deterministic assertion exists for these checks**: the model's verdict is the result. A "fail" becomes a defect marked "review before filing". |
| Plan checks | `agent.ts` `planChecks` | **Invents up to 3 checks** for the site | Guardrail filter: length, URLs, commands, injection, "not read-only" words |
| Run summary | `agent.ts` `summarize` | Writes 2-4 sentences from facts | `guardText`; falls back to a rules text |
| UI review ideas | `uireview.ts` `aiSuggestions` | Improvement suggestions | Guardrails; shown as suggestions, not defects |
| Locator healing (CLI) | `runners/playwright.ts` | Picks which current element matches a remembered one | Index must exist |
| Chat | `apps/api/src/assist.ts` | Converses with the tester | QA-only prompt, redaction |
| Jira analysis | `packages/reports/src/jira.ts` | Root-cause hypothesis text | Labelled as a hypothesis |

Prompt-injection posture: page text is framed as untrusted (`SYSTEM` in `agent.ts`), secrets are scrubbed from prompts, and model text shown to people passes `guardText`.

**Test data**: the model never sees secret values; it types `{{username}}`, `{{password}}` or `{{vault.name}}`. Other free text (up to 80 chars) **comes from the model**. During tasks, empty form fields can be asked from the tester in the chat (`askInputs`). There is no data generator (no Faker).

## 5. Caching and "learning" today

- **AI decision cache** (`packages/core/src/decisions.ts`, `packages/data/src/decisions.ts`, table `app_ai_decisions`): key = hash of goal + URL + title + page text + element list + history. An identical situation reuses the last action without a model call. A reused action that is rejected or fails is dropped. TTL 14 days since last use. **It stores the model's chosen action whether or not the outcome was verified**; there is no confidence and no human correction.
- **Locator memory** (CLI, `packages/runner/src/heal.ts`): remembered attributes of elements behind each selector; healing on drift.
- **Defect memory** (`packages/core/src/memory.ts`, `packages/pipeline/src/store.ts`): fingerprints, resolved/regressed lifecycle, similarity search (pgvector or a file store), flake rates.
- No dataset export, no few-shot retrieval.

## 6. Reporting today

- **Web**: step log (`steps`), `defects.json` (kind, title, detail, URL, screenshot, console/network panels), `network.json`, `network.har`, `console.log`, `ui.json`, `final.png`, `trace.zip`, `grid.json`, the run timeline (`app_run_events` / `app_run_steps`), PDF (`packages/reports/src/pdf.ts`), Jira drafts. Model calls and timings are in `RunSummary.timing` and `agent.aiCalls`; there is **no cost figure** (only counts and durations).
- **CLI**: `findings.json`, `score.json`, `events.json` (timeline), `flakes.json`, `impact.json`, `report.html` / `.pdf` (findings, score with inputs hash, defect history, flake rates, visual grid, timeline).
- Neither produces a `report.json` + `report.md` pair per element, a coverage percentage of interactable elements, or a state graph.

## 7. Guardrails today

- Scope: workspace allow-list (`app_scope_domains`), same-site navigation (route handler), private hosts blocked unless `QA_ALLOW_PRIVATE=1`, egress proxy in sandboxes.
- Action policy (`policy.ts`): logout **blocked** outright; delete/deactivate/pay/buy-now **blocked**; place order only with the `cod-order` approval and Cash on Delivery selected; payment fields never filled; off-site links blocked.
- Budgets: run time limit, agent time budget (`QA_AGENT_BUDGET_S`), max model calls (`QA_AGENT_MAX_CALLS`), steps per goal (`QA_AGENT_MAX_STEPS`). No depth budget for the live run, no money budget.
- No production-environment list; no payment test mode (payments are never attempted).
- Network and console errors are collected on every request and attached to defects.

## 8. Tests

`npm test` runs ~170 tests (`tests/*.test.ts`, Node test runner, tsx). The AI is mocked with small HTTP servers (`tests/mock-agent-llm.ts`, inline mocks). Fixture sites exist (`tests/fixtures/shop-site.ts`, `odd-shop.ts`, `forever-shop.ts`, plus inline servers in many tests). Database tests use `TEST_DATABASE_URL` and per-file databases. Docker tests skip when Docker is missing.

## 9. Fragile or unclear areas

1. **Two engines, no shared loop.** The web run and the CLI pipeline solve similar problems differently, which makes a single observe → act → verify loop a refactor rather than an addition.
2. **Site-type knowledge is hard-coded in the core**: product/cart/size selectors and English auth regexes in `live-run.ts`; "create account", "login here" and similar texts. Non-English or non-shop sites fall back to the AI.
3. **Coverage is not tracked.** The live run opens at most 4 links and never enumerates or tracks interactables; overflow menus are reachable only by an AI `hover`; iframes are not enumerated (`readPage` only queries the top document); the element list is capped at 40 (`QA_AGENT_ELEMENTS`) and sorted by viewport.
4. **The LLM decides pass/fail** for AI checks and for tester expectations written as checks; it also invents those checks. This is the opposite of the target principle.
5. **The decision cache learns unverified decisions** (anything accepted is cached), keyed on page text, so tiny text changes miss and wrong decisions are reused until they fail.
6. `data-qa-i` ids are **positional per observation**, not stable across pages or runs.
7. **Free text typed by the model** (names, search terms) is model-generated, not seeded.
8. Logout is blocked rather than "open and verify", so logout flows are never tested.
9. Model cost is not computed (no token prices), so a money budget is not enforceable today.
10. `live-run.ts` is long (~870 lines) with many nested closures; changes there have a wide blast radius.
