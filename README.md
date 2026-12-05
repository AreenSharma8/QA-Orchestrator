# QA Orchestrator

An agentic QA tool for websites and repositories you are **authorized** to test. It explores a site, plans bounded checks, runs them in real browsers (each run in a disposable sandbox when Docker is available), lets an AI agent carry out tasks and judge checks under strict guardrails, captures real evidence (screenshots, network calls, console output, HAR, recordings), remembers past defects, scores the result, and writes HTML/PDF reports and Jira-ready bug drafts.

Two ways to use it:
- **Web app**: sign up, paste a URL, answer a few questions, watch the run live, and get bug reports. Every run is also checked in several browsers and screen sizes at once.
- **Command line**: repository pipelines, pull-request runs, discovery and approved test catalogs, cross-browser visual baselines.

> **Status:** [docs/ROADMAP.md](docs/ROADMAP.md) records each phase and what was verified. Nothing here claims a feature works unless it was run.

## What it does

**Safety first**
- A run needs an authorization statement and a site on the workspace's allow-list. Out-of-scope and private hosts are blocked, including browser sub-requests, and every sandbox reaches the internet only through an egress allow-list proxy.
- An action policy decides what the AI agent may do: no leaving the site, no invented passwords, no payments, and an order only when the plan allows a Cash on Delivery test order.
- Secrets live in an encrypted vault (AES-256-GCM) and are removed from logs, live events, AI prompts, uploads and reports.

**Runs that recover instead of failing**
- Opening a page retries dropped or refused connections and timeouts, gives hosts that are waking up (502/503/504) another try, and accepts a page that only partly loads.
- A covered button gets the click delivered to it directly; fields that ignore normal typing are filled another way.
- AI checks never end as an error. Oddly worded verdicts are read, elements named instead of numbered are found, and a check whose actions go nowhere is judged from the page. Otherwise it is "unclear", with the reason.
- The run's time limit ends with a report of everything checked so far, not a failure.

**Web app** (`apps/web`, `apps/api`, `apps/worker`)
- Sign in or sign up on the home page, at `/login` or at `/signup`. A new account gets its own workspace.
- Workspace: chat intake, a live browser view, a network inspector and bug-report drafts. It works at desktop, tablet and phone widths.
- **Cross-browser grid**: after each run, the visited pages are opened in Chromium, Firefox and WebKit at the chosen screen sizes, at the same time. Each one runs in its own sandbox: its own container (or microVM on a KVM host), network, egress proxy and browser profile. Issues found in only some browsers are named as such. Configure it in Settings → Browsers & screen sizes.
- Runs are records with a state machine, retries and recovery. A browser that reconnects replays the live stream. Evidence goes to object storage.
- Monitoring: scheduled read-only re-runs, with alerts only when a problem shows up in 2 of the last 3 runs, sent to an optional webhook.
- Settings: test data vault, members and roles, allowed sites, browser and grid, monitoring, Jira, account and workspaces. Every section shows loading, content, an empty state, or its error in place.
- Single sign-on (OpenID Connect), Jira Cloud export, PDF reports.

**Command line** (`apps/cli`)
- `qa run`: detects the stack, builds a bounded plan from a fixed tool catalog, and runs browser, API, static, passive-security and visual-grid checks. Reports include the run timeline, flake rates, defect history by fingerprint, and a versioned quality score with its inputs.
- `qa pr`: maps a pull request's changed files to the routes, workflows and API checks they can affect, and runs only those against the preview URL.
- `qa discover` / `qa catalog generate|review|approve`: explores the real site within a budget (pages, depth, seconds, actions) with page-state fingerprints and optional vault login, then turns it into a reviewable flow catalog and test cases that are reused unchanged until you approve a change.
- `qa visual approve`: approves cross-browser screenshots as baselines (per browser, OS and width).
- `qa browsers [--check <url>]`: lists every browser target and whether it is usable here. Targets: Playwright builds, the Chrome and Edge installed on this machine, Playwright browser servers on your VMs (`QA_BROWSER_SERVERS`), and BrowserStack / LambdaTest.

**AI**: one provider-neutral client (OpenAI-compatible) with two tiers. A vision model reads screenshots; an optional fast model handles text-only steps. It stays inside free-tier limits (requests per minute and per day, shared through Redis), caches decisions per page, and falls back to fixed rules when no model is available.

## Quick start

Requires Node 24+ and Docker (for Postgres, Redis, the S3 store and the sandboxes).

```powershell
npm install
npx playwright install chromium firefox webkit
docker compose up -d
npm run build:runner
npm run typecheck
```

Copy `.env.example` to `.env` and fill in the AI model and `QA_VAULT_KEY`. `.env` is git-ignored; never commit it. Check the model with:

```powershell
npm run ai:check
```

### Web app

```powershell
$env:DATABASE_URL="postgres://postgres:qa_local_only@127.0.0.1:15432/qa"; $env:REDIS_URL="redis://127.0.0.1:6379"; $env:APP_ORIGIN="http://localhost:3000"; npm run serve -- --port 8080
```

```powershell
npm run web:dev
```

Open http://localhost:3000. The first visit creates the owner account; later visitors can sign up (`QA_SIGNUP=off` allows invites only). Add a site under Settings → Allowed sites, or confirm it in a session's first question. `npm run worker` runs browser jobs in a separate process when Redis is set.

### Command line demo

A small app with seeded defects (local process mode, **not isolated**):

```powershell
npm run demo -- --start --allow-private --authorized-by "my local demo"
```

The report path is printed (`runs/<run-id>/report.html` and `report.pdf`). Retest after a simulated fix with `npm run demo:fixed -- --start --allow-private --authorized-by "my local demo"`. Fixed defects become *resolved*; the rest stay open.

## Tests

```powershell
$env:TEST_DATABASE_URL="postgres://postgres:qa_local_only@127.0.0.1:15432/qa_test"; npm test
```

Tests use their own databases (`qa_test` and per-file copies), never the dev database. Tests that need Docker, Redis or installed browsers skip with the reason when those are missing. Web-app tests set `QA_GRID=0`; only `tests/grid-run.test.ts` starts grid sandboxes.

## Main settings (`.env`)

| Setting | Purpose |
|---|---|
| `QA_LLM_BASE_URL`, `QA_LLM_MODEL`, `QA_LLM_API_KEY` | Vision model (OpenAI-compatible). `QA_LLM_FAST_*` for the optional text model; `QA_LLM_RPM` / `_TPM` / `_RPD` for free-tier limits |
| `DATABASE_URL`, `REDIS_URL`, `QA_VAULT_KEY`, `APP_ORIGIN` | Web app database, queue and live stream, vault key, UI origin |
| `QA_SIGNUP=off` | Turn self-service sign-up off (invites only) |
| `QA_GRID=0` | Turn the cross-browser grid off for every workspace |
| `QA_SCHEDULER=0`, `QA_SCHEDULE_TICK_S` | Turn monitoring schedules off; how often due schedules are checked |
| `QA_WEB_RUN_LIMIT_S` | Time limit per web run (the run stops with a report) |
| `QA_BROWSER_SERVERS` | Playwright browser servers on your VMs, as JSON |
| `QA_BROWSERSTACK_USERNAME` / `_ACCESS_KEY`, `QA_LT_USERNAME` / `_ACCESS_KEY` | Cloud device providers |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Single sign-on |

## Repository layout

| Path | Purpose |
|---|---|
| `apps/web/` | Next.js UI: home with sign-in and sign-up, workspace (chat, live browser and grid, network, bug reports), run history, exported tickets, settings |
| `apps/api/` | Fastify API: accounts, sign-up, roles, workspaces, SSO, vault, intake, chat, runs and live stream, schedules and alerts, grid settings, Jira, PDFs |
| `apps/worker/` | Run worker: queued runs, the cross-browser grid, alerts after scheduled runs, recovery of stalled runs, janitor |
| `apps/cli/` | Command line: `run`, `pr`, `discover`, `catalog`, `visual`, `browsers`, `serve`, `worker`, `mock-jira`; scripts (`build:runner`, `ai:check`, `ai:smoke`) |
| `packages/core/` | Domain model: types, scope, action policy, run state machine, redaction, score, fingerprints, impact mapping, monitoring rules, timeline, catalogs and flows |
| `packages/data/` | PostgreSQL migrations and stores, Redis queue and live bus, vault, evidence storage, schedules and alerts, grid settings |
| `packages/ai/` | Model client with tiers, free-tier quota and refusal handling |
| `packages/runner/` | Browser runs, AI agent, resilient navigation and actions, browser targets, cross-browser grid, sandboxes (local, Docker, microVM slot), runners, discovery |
| `packages/pipeline/` | CLI pipeline: plan, execute, score, report, history |
| `packages/reports/` | Jira drafts and export, HTML and PDF reports, mock Jira |
| `docker/`, `docker-compose.yml` | Hardened runner image; Postgres (pgvector), Redis and the S3 store (SeaweedFS) |
| `demo-app/` | Seeded-bug demo target, with visual configs and baselines |
| `tests/` | Unit, integration and end-to-end tests with fixtures and mock services |
| `docs/` | `ROADMAP.md` (phases and status), `TECH_STACK.md` |
