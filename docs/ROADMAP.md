# Re-architecture roadmap

The plan agreed on 4 December 2026, adapted to this codebase. Each phase ends with every test passing and its own commit(s). Phases 1–3 are blockers; the rest depend on them.

## Decisions

| Topic | Decision |
|---|---|
| Backend framework | **Fastify** (schema validation, throughput). All Express routes are rewritten. |
| Repository | **Full monorepo**: `apps/web`, `apps/api`, `apps/worker`, `apps/cli`, `packages/core`, `packages/runner`, plus `packages/data` (database, migrations, queue, live bus) and `packages/ai` (model client), which api and worker both need. |
| AI | One **provider-neutral client** (OpenAI-compatible, JSON-schema output, streaming). Two tiers set in `.env`: a fast text model for routine steps (e.g. OpenCode DeepSeek v4.1 Flash free) and a vision model for screenshots and verdicts (e.g. Gemini free tier). Local Ollama stays a fallback. Decisions cached by page fingerprint. |
| Isolation | **Runner interface now**, with a hardened **DockerRunner** (tier 1), egress allowlist, janitor and clean-state guarantees. A **FirecrackerRunner** is stubbed behind the same interface for a Linux/KVM host (KVM exists in this laptop's WSL2, but 8 GB RAM is too little for a microVM fleet). |
| Not possible from this machine | Real Safari, macOS, iOS, Windows VMs and Android farms need Apple hardware, Windows licences or device providers. The runner interface leaves a slot for them. |

## Where today's code goes

| Today | New home |
|---|---|
| `web/` | `apps/web` (Next.js 16 latest patch, Tailwind v4) |
| `orchestrator/src/server.ts`, `app/routes.ts`, `auth.ts`, `oidc.ts`, `intake.ts`, `assist.ts`, `vault.ts`, `jira.ts`, `pdf.ts`, `mock-jira.ts` | `apps/api` (Fastify) |
| `app/jobs.ts` (worker part) | `apps/worker` |
| `cli.ts`, `pipeline.ts`, `report.ts`, `store.ts`, `summarize.ts`, `embed.ts`, `catalog/store.ts`, `scripts/` | `apps/cli` |
| `types.ts`, `scope.ts`, `guardrails.ts`, `fingerprint.ts`, `score.ts`, `redact.ts`, `memory.ts`, `testcases.ts`, `testdata.ts`, `detect.ts`, `plan.ts`, `catalog/*` (except store), `app/scrub.ts`, `app/security.ts`, `app/evidence.ts`, shared types (plan, intake, run summary, defects) | `packages/core` (+ new `policy.ts`: action policy) |
| `app/db.ts`, `app/bus.ts`, queue producer from `app/jobs.ts`, uploads/run paths from `app/assist.ts`, `db/*.sql` | `packages/data` (+ migration runner, `run_events`) |
| `llm.ts`, model client from `app/agent.ts` (`chatJson`, `chatStream`, `warmUp`) | `packages/ai` |
| `runners/*`, `executor.ts`, `runner-cli.ts`, `discovery/*`, `app/live-run.ts`, agent loop from `app/agent.ts`, `uireview.ts`, `websec.ts`, `annotate.ts`, `panels.ts`, `report-html.ts` | `packages/runner` (+ `Runner` interface) |
| `demo-app/`, `ai/` (Python), `docker/`, `targets/` | unchanged (`ai/` later folds into `packages/ai`) |

## Phases

### Phase 1: Stack and structure
1. Monorepo restructure as above, cycles broken (shared types and the queue producer move down into packages). Behaviour unchanged; all tests pass.
2. Fastify replaces Express: same routes and responses, schema validation on every body, SSE, raw image uploads, cookies, CSRF, OIDC. **Done:** `apps/api/src/routes.ts` is a Fastify plugin (`appRoutes`, prefix `/api`); shared helpers in `apps/api/src/http.ts`. Express is no longer used anywhere; `demo-app` (the seeded test target) runs on Fastify too, with byte-identical responses.
3. Tailwind v4 (official upgrade tool, CSS-first config), Next.js latest 16.x patch, BullMQ latest 6.x, versions pinned. **Done:** Tailwind 4.3.5 via `@tailwindcss/upgrade` (v3 border, cursor and placeholder defaults kept), Next.js 16.5.0, React 19.3.1, BullMQ 6.7.12; all versions exact, `.npmrc` `save-exact=true`. TypeScript 7 and ioredis 6 are new majors and are left for a separate upgrade.

### Phase 2: Foundation
1. **Migrations**: numbered SQL files with a runner and a `schema_migrations` table (replaces "run every .sql at start").
2. **Data model**: projects, flow-catalog versions, runs, steps, evidence, defects, regressions, browser/OS matrix results.
3. **Job state machine**: `queued → running → passed | failed | cancelled`, side states `retrying`, `interrupted`; every transition written to `run_events` with a sequence number (the database is the source of truth, Redis only delivers).
4. Idempotent steps (`run_id + step_id`), retries only for retryable errors with exponential backoff, cancellation checked between steps, stalled-job recovery that ends as `interrupted` after N recoveries (fixes runs left "running" when the servers stop), dead-letter queue with a retry button, per-project and global concurrency, PR runs above scheduled checks.
5. **Action policy** module: every action is `read`, `safe`, `risky` (needs an approval token, e.g. a Cash on Delivery order) or `blocked` (pay, delete, log out, leave scope). The agent cannot bypass it.
6. **Scope allowlist**: registered, owner-confirmed domains; ZAP and hosted runs only against them.

**Phase 2 status: done.** Migrations (`packages/data/migrations`, runner in `packages/data/src/db.ts`); run records, the state machine (`packages/core/src/runstate.ts`) and the event log (`packages/data/src/runstore.ts`); retries with backoff for retryable errors only, heartbeats, stalled-run recovery ending as `interrupted`, the dead-letter list with Retry, per-site concurrency and priorities (`apps/worker/src/jobs.ts`, `packages/data/src/runs.ts`); the action policy (`packages/core/src/policy.ts`, used by the agent and the fixed steps); the scope allowlist (`packages/data/src/allowlist.ts`, Settings → Allowed sites). Tests: `tests/runs.test.ts`.
Data model note: the tables written today are added now (runs, run events, steps, defects, allowed sites). Flow-catalog versions, regressions and browser/OS matrix results get their tables in the phases that produce them (6 and 7), so their shape follows real data instead of guesses. PR and scheduled runs already have their queue priority (`kind`); Phase 8 starts creating them.

### Phase 3: Isolation
1. `Runner` interface (`start`, `exec`, `collectEvidence`, `stop`); the job system only talks to it.
2. `DockerRunner`: non-root, read-only root filesystem, dropped capabilities, seccomp, CPU/memory/PID/time limits, no Docker socket or host mounts, a fresh network and profile per run.
3. Egress proxy with the registered domains; private ranges and `169.254.169.254` blocked and logged.
4. Janitor job removing containers older than their maximum runtime; clean state between runs.
5. Tier policy chosen by the job (trusted → Docker; user URLs/production → microVM or managed sandbox); `FirecrackerRunner` stub.
6. Acceptance tests: metadata address blocked, fork bomb contained, no files leak between runs, orphan removed by the janitor, start-up and run times recorded per tier.

**Phase 3 status: done for pipeline steps.** `packages/runner/src/isolation/`: `runner.ts` (interface, tier policy), `local.ts`, `docker.ts`, `firecracker.ts` (stub with the intended design), `egress-proxy.ts` (policy in `packages/core/src/egress.ts`), `janitor.ts`. The executor talks only to runners; the worker runs the janitor. Acceptance tests in `tests/isolation.test.ts` (Docker ones run when Docker and the runner image are available) all pass; the seeded demo catches every bug in both the local and the Docker tier. Measured on this laptop: local start 5 ms, Docker start about 2.3 s and stop about 1.2 s per step.
Not yet: live web runs from the app still run inside the worker process (their screencast, chat hand-off and form-value requests need a two-way channel to the sandbox, which Phase 4's event stream provides); they then move onto the same Runner interface. In the Docker tier, project scripts get the repository without `node_modules`.

### Phase 4: Live stream and evidence
1. SSE with `Last-Event-ID`: missed events replayed from `run_events`.
2. Screencast backpressure: capped frame rate (2–5 fps), JPEG quality ~60, frames dropped when the client falls behind; only key screenshots stored.
3. Evidence to object storage (MinIO locally, S3 in production) with size limits and retention.
4. Redaction enforced in one place before any storage, AI call, log or report.

**Phase 4 status: done.** Replay: `packages/data/src/live.ts` (run emitter: redact → store with the run's next sequence number → publish) and the stream route in `apps/api/src/routes.ts`; a new viewer now also sees the step log from before it connected. Backpressure: frames capped at 4 fps per run (newest wins) and dropped per viewer while its socket is backed up; frames are never stored (only the last one, in Redis, for a new viewer). Evidence: `packages/data/src/evidence.ts` + migration 0005 (`app_evidence`), uploaded at run end, restored by `ensureRunDir()` for the API, PDFs and Jira, swept by the janitor. Redaction: `packages/core/src/redaction.ts`, used by the emitter, uploads, the AI client, process logs and Jira. Tests: `tests/live-evidence.test.ts`.
Deviation: the local object store is **SeaweedFS** (S3 API) instead of MinIO, whose community images are no longer published on Docker Hub or quay.io; the code is plain S3, so MinIO, S3 or any S3-compatible store works by setting `QA_S3_ENDPOINT`.

### Phase 5: Faster AI decisions
1. Provider-neutral client with two tiers (fast text / vision) configured in `.env`.
2. Decision cache by page fingerprint + goal; per-run AI budget; timing per call (already recorded).
3. Self-healing locators: role → label → text → test ID → AI, every healing logged and flagged for review.

**Phase 5 status: done.** Tiers: `packages/ai/src/client.ts` (routing, fallback, per-call model/tier log, warm-up of local models only). Decision cache: `decisionKey` / `DecisionCache` (`packages/runner/src/agent.ts`, types in `packages/core/src/decisions.ts`), stored in `app_ai_decisions` (migration 0006, `packages/data/src/decisions.ts`), pruned by the janitor; per-run call budget. Self-healing: `packages/runner/src/heal.ts`, used by the CLI browser runner for fill/click/fillEnv/expectVisible/expectText, memory kept per project. Tests: `tests/ai-speed.test.ts`.
How much faster depends on the models chosen: the cache removes model calls entirely when a run repeats a situation (a rerun of the same plan on an unchanged site makes no AI calls for those steps); the fast tier speeds up text-only steps once `QA_LLM_FAST_MODEL` points at a fast hosted model (for example Gemini Flash through Google's OpenAI-compatible endpoint, or a DeepSeek model through OpenCode). Measured numbers come from the History page's execution timings once a fast model is configured.

### Phase 6: Cross-browser visual grid
1. Chromium, Firefox and WebKit on Linux (Docker tier); desktop, tablet and phone widths for each key route and state.
2. One baseline per browser/OS; pixel diff with thresholds plus structural checks (overflow, clipped text, overlaps, missing images, differing computed styles).
3. Stability: frozen animations, fixed clock and seed, masked dynamic areas.
4. Console and network errors per browser; a browser × route grid with side-by-side diffs in the report; approved differences on an allowlist.

**Phase 6 status: done for the CLI pipeline.** `packages/runner/src/runners/visual.ts` is the `visual_grid` tool: Chromium, Firefox and WebKit at desktop (1440), tablet (834) and phone (390) widths for each route in a config's `visual` section; frozen animations and transitions, fixed clock, seeded `Math.random`, masked dynamic areas; layout checks (overflow, clipped text, overlapping controls, broken images) and computed-style differences between browsers; console and network errors that only one browser has; a pixel diff against `visual-baselines/<browser>-<os>/<width>/<route>.png` (0.2 % of pixels by default) with `visual-allowlist.json` for accepted differences; the grid report `evidence/visual/index.html`. `qa visual approve` turns a run's captures into baselines. It runs in the local and Docker tiers (the runner image has all three browsers). Example: `demo-app/qa.visual.config.json`. Tests: `tests/visual.test.ts`.
Not yet: the web app's live runs do not run the grid (they use the profile's one browser); baselines are per OS, so Windows and Linux (Docker) baselines are kept apart.

### Phase 7: Flow discovery and reports
1. Crawler with an exploration budget, page-state fingerprints, login through the vault, a reviewable flow catalog.
2. Reports: run timeline from `run_events`, the visual grid, flake rates, defect fingerprints and regressions, a versioned quality score with its inputs.

**Phase 7 status: done.**
- Discovery (`packages/runner/src/discovery/discover.ts`):
  - An exploration budget of pages, depth, seconds (`--max-seconds`, default 600) and actions (`--max-actions`, default 1000; page loads, clicks and fills). When a limit runs out, the crawl stops and the inventory records which one in `budget`.
  - Page-state fingerprints (`stateFingerprint` in `packages/core/src/catalog/inventory.ts`) cover the state, forms, buttons, controls and the pattern of every link. A page with the same fingerprint as an earlier one is recorded with `sameAs`, and its links are not explored again. Nothing is lost: same fingerprint means the same ways out.
  - Every link, redirect, login submit and shop button is recorded as a flow step (`flows`).
  - Login through the vault: `--vault-email` / `--vault-password` / `--workspace` name the secrets, which `revealByName` decrypts. Each use is audited, by name only. The inventory records only where the credentials came from.
  - `qa catalog review` writes `catalog/review.html`, the reviewable flow catalog (`packages/core/src/catalog/flows.ts`). It shows the shortest click path to every page, pages no click reaches, open questions, and the proposed cases with their diff. It is reviewed before `catalog approve`.
- Reports:
  - Web runs: the run PDF has a run timeline built from `app_run_events` and `app_run_steps` (`runTimeline`). Each state shows how long it lasted.
  - CLI runs: they record their own timeline (`events.json`: plan, app start, each tool step with its duration, scoring). `report.html` adds that timeline, the visual grid with embedded thumbnails, flake rates over the last 20 runs (`flakeRates`), the defect history by fingerprint (open, resolved, regressed), and the score inputs.
  - Flake rates count retries that passed (`flaky`) and pass/fail changes at the same commit. A change after a new commit counts as a regression, not a flake.
  - The findings score is versioned (`SCORE_VERSION` = `findings-2`) and records every input (weights, penalties, checks per category, each defect's penalty, environment failures) with an inputs hash.
- Tests: `tests/discovery-reports.test.ts`.

### Phase 8: PR-scoped runs and monitoring
1. Changed files → routes and flows; only affected tests against a per-PR preview.
2. Scheduled read-only checks (BullMQ repeatable jobs); alerts on confirmed failures (two of three runs), not single flakes.

**Phase 8 status: done.**
- Pull-request runs: `qa pr --config <cfg> --repo <app> --base origin/main [--head HEAD] [--preview-url <url>] [--changed a,b]`.
  - It reads the changed files with `git diff --name-only --relative base...head`, inside the app's folder.
  - `impactOf` (`packages/core/src/impact.ts`) decides each file, with a reason, in this order:
    1. an explicit `impact.rules` glob in the config;
    2. ignored: docs, tests, markdown, CI;
    3. shared: server, layouts, styles, lockfiles, configs, `*common*`, `lib/`; these run everything;
    4. a name match to a route ("cart.html" → `/cart`; home/index → `/`), a workflow (by name or the URLs it visits) or an API check;
    5. anything else runs everything, to be safe.
  - `scopeConfig` narrows the routes, workflows, API checks and visual-grid routes to the affected ones, and the run goes to the preview URL. A docs-only change needs no run.
  - The run writes `impact.json`. The report gets a "Pull request scope" section that says why each file did or did not widen the run.
- Monitoring (web): `app_schedules` and `app_alerts` (migration 0007, `packages/data/src/schedules.ts`).
  - Schedules: a schedule repeats a planned session every N minutes (5 minutes to 1 week) as a `scheduled` run. It needs a planned session on an allowed site.
  - Read-only: scheduled runs always use `readOnlyPlan`, meaning public pages and the passive security baseline. There is no login, sign-up, cart or order. Creating a schedule lists what it drops.
  - The tick: one `UPDATE` claims due schedules, so two ticks or two workers never start the same slot twice. A busy session or a site removed from the allowlist is skipped and noted. With Redis the tick is a BullMQ job scheduler (`upsertJobScheduler`, one tick for all workers); without Redis it is a timer in the API process.
  - Alerts: after each scheduled run, `decideAlerts` (`packages/core/src/monitor.ts`) compares problem keys (defect kind + title without numbers, ids or quoted values; a run that did not finish counts too) over the last 3 runs. A problem in 2 of them opens an alert, once. A single occurrence is a possible flake and stays quiet. 2 clean runs resolve the alert.
  - Delivery: alerts are always stored; an admin can set a webhook that receives `alert.opened` / `alert.resolved` as JSON.
  - API: `GET/POST /schedules`, `POST/DELETE /schedules/:id`, `GET /alerts?state=open`, `GET/POST /settings/alerts`.
- Tests: `tests/pr-monitoring.test.ts`.
- Not yet: a screen for schedules and alerts in the web app (they work through the API), and catalog-mode PR runs (`qa pr` narrows the hand-written config, not an approved catalog).

### Phase 9: Real browsers and operating systems
Real Safari, Windows Chrome/Edge, macOS, iOS and Android through VM or device providers behind the `Runner` interface.

**Phase 9 status: done as far as this machine allows.** `packages/runner/src/browsers/targets.ts` is the browser-side slot next to the sandbox `Runner`. Every browser is a target with an id, an engine, an OS and a kind, and a provider opens it:
- `bundled`: Playwright's Chromium, Firefox and WebKit (ids `chromium`, `firefox`, `webkit`; Phase 6 baselines keep their folders).
- `installed`: the real branded browsers installed here, `chrome` and `msedge` (and their beta channels). On this laptop, real Chrome 158 and Edge 158 on Windows 11 are verified.
- `server`: a Playwright browser server on a machine you run, such as a Windows, macOS or Linux VM running `npx playwright run-server`. It is listed in `QA_BROWSER_SERVERS` (JSON), with ids like `server:<name>`. This is tested with a real browser server.
- `cloud`: BrowserStack (`QA_BROWSERSTACK_USERNAME` / `_ACCESS_KEY`) and LambdaTest (`QA_LT_USERNAME` / `_ACCESS_KEY`) over their Playwright endpoints. Targets: Safari's engine on macOS, Chrome and Edge on Windows 11, Firefox, and Chrome on real Android phones (opened as a device). Access keys are registered with central redaction. The endpoints and capabilities are unit-tested; they are **not verified against a live account** (none here).
- Safari on iOS is listed as not possible through Playwright: it needs Appium / WebDriver, which is not built. A config that asks for it gets that reason.
- Remote targets (`server`, `cloud`) reach the site directly, not through the run's egress proxy. Scope is still enforced on their requests (`guardScope`, and the grid's own route check). Local sites need the provider's tunnel (`QA_BROWSERSTACK_LOCAL=1`, `QA_LT_TUNNEL=1`).
- The visual grid takes `visual.targets` (any ids) instead of `visual.browsers`. Baselines go to `visual-baselines/<target>-<os>/`. A phone target is captured once per route at its own screen size.
- `qa browsers [--targets a,b] [--check <url> --authorized-by <text>]` lists every target with whether it is usable here and why not; `--check` opens the page on each ready target, with its version, user agent and a screenshot.
- Tests: `tests/browsers.test.ts`.
- Not yet: the main browser checks (`playwright_browser`) still use one browser; the visual grid, `qa browsers` and the web runs' cross-browser grid take targets.

**Web runs: cross-browser grid** (`packages/runner/src/grid-run.ts`):
- After a web run, the pages it visited (up to 4) are checked in every browser and screen size the workspace chose (Settings → Browsers & screen sizes; default Chromium, Firefox and WebKit at desktop and phone). The cells run at the same time, 3 at once by default.
- Each cell runs in its own sandbox: a microVM where a KVM host is configured, otherwise its own hardened Docker container. Every sandbox has its own network, egress proxy, browser profile, limits (0.9 GB, 1.5 CPUs) and output folder, and is removed afterwards. Without Docker, each cell runs as its own local process, and the UI says it is not sandboxed.
- Each cell checks layout (overflow, clipped text, overlaps, broken images), console errors and failed requests. Cells are then compared: an error that only some browsers have is reported as "only in <browser>". The issues join the run's defects, with the cell's screenshot, so they flow into the bug drafts and the PDF.
- The Live browser pane has a **Live / Grid** switch. Grid tiles show each cell's state as it changes (waiting, starting its sandbox, running, done), its capture, the issues found and its sandbox. A tile opens the full capture (`GET /sessions/:id/grid/:cell`).
- Tests: `tests/grid-run.test.ts` (6 cells on a fixture site in the local tier; 3 cells at once in 3 separate containers in the Docker tier, all removed afterwards).

### Throughout
OpenTelemetry tracing from API through queue to runner; metrics for queue depth, run duration and failure rate; flake quarantine; Docker Compose for development, Linux KVM hosts and an egress allowlist in production.
