# AI QA Orchestrator: technical stack and systems

What the application is built with, how its parts fit together, and the methods used to build it. Versions are the ones installed in this repository (December 2026).

## 1. What the application is

An AI-assisted QA (quality assurance) tool that tests a website the way a tester would, then reports what is wrong with evidence. It has two modes:

| Mode | Entry point | What it does |
|---|---|---|
| **Web app** (main product) | `npm run serve` (API) + `npm run web:dev` (UI) | A three-panel workspace: chat intake with the AI, a live view of the browser under test, and a network inspector with Jira drafts. A run logs in, browses, shops, fills forms, reviews the UI, runs a security scan and produces one PDF of all defects. The tester can steer the AI from the chat during a run. |
| **CLI pipeline** | `npx tsx apps/cli/src/cli.ts run …` | Repository-level QA for CI: detects the stack, plans approved tools, runs static checks, project scripts, API checks, Playwright browser checks and a security baseline, scores the result and writes an HTML/PDF report. Also *discovery* (crawl a site and build a test catalog) and *catalog regression* runs. |

## 2. Languages

| Language | Where |
|---|---|
| **TypeScript** (strict, ES2022, ESM) | All of the orchestrator (API, worker, runners, AI agent) and the web app |
| **TSX / React (JSX)** | Web app pages and components |
| **SQL** (PostgreSQL) | Numbered migrations in `packages/data/migrations/` (`0001_pipeline_store` … `0004_scope_allowlist`) |
| **Python** | `ai/agent.py`: provider-agnostic LLM planner/summarizer for the CLI pipeline |
| **CSS** (Tailwind utility classes + a small `globals.css`) | Web app styling |
| **HTML** | Report templates (HTML rendered to PDF), DevTools-style evidence panels |
| **JavaScript** | `demo-app` (Fastify demo site with seeded bugs), test helpers, scripts |
| **YAML / JSON** | `docker-compose.yml`, GitHub Actions workflow, configs, test catalogs |
| **Shell / PowerShell** | Local start-up and helper commands (Windows 11 development machine) |

## 3. Architecture

```
Browser (tester)
   │  http://localhost:3000
   ▼
Next.js web app (React UI) ──/api proxy──► Fastify API (:8080) ─────► PostgreSQL 16 + pgvector
   ▲                                          │   │                      (users, sessions, chat,
   │  Server-Sent Events (live frames,        │   │                       vault, drafts, audit)
   │  steps, network, chat stream)            │   └──► Redis 7 (BullMQ queue + pub/sub)
   │                                          ▼
   │                                   Run worker (BullMQ)
   │                                          │
   │              ┌───────────────────────────┼──────────────────────────────┐
   │              ▼                           ▼                              ▼
   │      Playwright + Chromium        AI agent (LLM client)           Docker
   │      (drives the site under       Ollama qwen3.5:4b, or any       OWASP ZAP baseline
   │       test, HAR, screenshots,     OpenAI-compatible model          (passive scan)
   │       CDP screencast)             (vision + JSON schema)
   │              │
   └──────────────┴── evidence on disk: runs-web/<session>/ (HAR, screenshots, PDFs, logs), uploads-web/
```

- The web app never talks to the API cross-origin: Next.js rewrites `/api/*` to the API (`QA_BACKEND_URL`), so the session cookie stays first-party.
- A run is a queued job: the API queues it in Redis (BullMQ); the worker (same process by default, separate with `QA_WEB_WORKER=0`) runs it and streams progress back over Redis pub/sub to every browser watching.

## 4. Stack by layer

### 4.1 Frontend (`web/`)
| Technology | Version | Use |
|---|---|---|
| **Next.js** (App Router) | 16.5.0 | Pages: workspace (`/`), login, history, settings, exports; `/api` proxy (rewrites); security headers |
| **React** | 19.3.1 | UI components: chat pane, live viewport pane, network pane, Jira pane, shell |
| **Tailwind CSS** v4 + `@tailwindcss/postcss` | 4.3.5 | Styling (dark theme, utility classes). CSS-first config: theme colours and fonts in `@theme`, component classes as `@utility` in `app/globals.css`; no `tailwind.config.ts` |
| **TypeScript** | 5.9.3 | Typed components and API client (`apps/web/lib/api.ts`) |
| Browser APIs | — | `EventSource` (live stream), `fetch`, `canvas` + `createImageBitmap` (resize/convert attached images), drag-and-drop, clipboard paste |

### 4.2 Backend / API (`apps/api/`)
| Technology | Version | Use |
|---|---|---|
| **Node.js** | 24 | Runtime |
| **Fastify** | 5.12 | HTTP API: web app API under `/api` (cookie sessions, CSRF hook, body type schemas), legacy machine API (Bearer key) |
| **tsx** | 4.23 | Runs TypeScript directly (no build step) |
| **Server-Sent Events** | — | Live run stream: browser frames, steps, network entries, defects, AI status, streamed chat replies. A run's events (all but frames) are numbered and stored in `app_run_events` (`id: <run>:<seq>`); a reconnect with `Last-Event-ID` gets only what it missed, a new viewer gets the run so far. Frames are capped at `QA_SCREENCAST_FPS` (default 4) and dropped for a viewer whose connection is backed up (newest frame wins) |
| **jose** | 6 | OpenID Connect single sign-on (authorization code + PKCE, ID token verification) |
| Node `crypto` | — | scrypt password hashing, AES-256-GCM vault encryption, random tokens, timing-safe comparisons |

Main API areas: auth (password, SSO, bootstrap), workspaces and members (roles owner/admin/member), vault, test sessions (intake questions → plan → start/cancel/rerun), chat messages (hints, instructions, form values, AI replies), image uploads, live stream, network/HAR/screenshots, Jira settings/drafts/push, PDF reports, performance history, audit log.

### 4.3 Job queue and messaging
| Technology | Version | Use |
|---|---|---|
| **Redis** | 7 (alpine, Docker) | Queue store and pub/sub bus |
| **BullMQ** | 6.7.12 | Delivers run ids (job id = run id): priorities (interactive > PR > scheduled), exponential retry backoff, stalled-job recovery, delayed re-delivery while a site is busy |
| **ioredis** | 5.11 | Redis client (pub/sub bus for live events) |
| In-memory fallback | — | Queue (same priorities and retry delays) and bus work without Redis for tests and quick local use |

### 4.4 Database
| Technology | Version | Use |
|---|---|---|
| **PostgreSQL** | 16 (`pgvector/pgvector:pg16` image) | All persistent data |
| **pgvector** | — | `vector(128)` embeddings with an HNSW index for "seen this defect before" matching (CLI store) |
| **node-postgres (`pg`)** | 8.23 | Database client, connection pool |

Tables: `app_users`, `app_workspaces`, `app_memberships`, `app_auth_sessions`, `app_oidc_states`, `app_vault`, `app_test_sessions`, `app_messages`, `app_audit`, `app_settings`, `app_drafts`, `app_runs`, `app_run_events`, `app_run_steps`, `app_defects`, `app_scope_domains` (web app); `runs`, `findings`, `test_catalogs` (CLI pipeline); `schema_migrations`. Tests use a separate database (`qa_test`), never the development one (`qa`).

**Migrations**: `migrate()` (run by the API at start) applies the numbered files not yet in `schema_migrations`, each in its own transaction, under a Postgres advisory lock. Each applied file's checksum is stored; editing an applied migration is refused, so schema changes are always a new file.

**Run lifecycle**: a test session can have many runs (`app_runs`). States: `queued → running → passed | failed | cancelled`, with `retrying` (a retryable error with attempts left; 5 s, 10 s, 20 s backoff) and `interrupted` (its worker stopped and it stalled too often, or it is too old to restart). Every change is a numbered row in `app_run_events`; the session's state follows its latest run. Failed and interrupted runs form the dead-letter list (History page, "Retry run" in the chat). Steps and defects are indexed in `app_run_steps` / `app_defects`, keyed so a retry rewrites rather than duplicates. The worker sends a heartbeat every 15 s; a sweep at start (and every minute with Redis) re-delivers runs nothing is executing.

### 4.5 Browser automation
| Technology | Version | Use |
|---|---|---|
| **Playwright** | 1.65.1 | Drives Chromium (headless, or visible Google Chrome in watch mode `QA_WEB_WATCH=1`); Firefox and WebKit for the cross-browser visual grid |
| **pixelmatch** + **pngjs** | 8.0 / 7.0 | Pixel diff of visual-grid captures against their baselines |
| **Chrome DevTools Protocol (CDP)** | — | Live screencast to the viewport pane, request initiators, half-size screenshots for the AI |
| HAR recording | — | Full network log of each run, scrubbed of secrets |
| Playwright tracing | — | `trace.zip` when no secret was typed |

What a run checks: page loads and slow pages, HTTP 4xx/5xx and failed requests, console and page errors, visible error messages (highlighted on screenshots), broken images, login and sign-up (with retry of server time-outs), shopping journey (product, size, cart, total), UI & UX review (animations, reduced motion, layout shift, LCP, labels, alt text, mobile view at 390 px, tap targets), and security traffic checks.

### 4.6 AI layer
| Part | Technology | Use |
|---|---|---|
| Model runtime (local) | **Ollama** 0.40 with **qwen3.5:4b** (vision, 4-bit) on a GTX 1650 Ti | Default model, called through Ollama's OpenAI-compatible API |
| Model interface | **OpenAI-compatible Chat Completions**, two tiers | **vision** (`QA_LLM_*`, or `QA_LLM_VISION_*`): calls with screenshots; **fast** (`QA_LLM_FAST_MODEL`, optional `_BASE_URL` / `_API_KEY` / `_REASONING_EFFORT`): text-only calls. Without a fast model every call uses the vision model. A failed fast-tier call is retried once on the vision tier. Any compatible provider works (Gemini, OpenCode, OpenRouter, Groq, Ollama) |
| Structured output | `response_format: json_schema` | Agent actions (`click`, `hover`, `fill`, `scroll`, `goto`, `done`, `verdict`, `give_up`), planned checks, UI suggestions |
| Streaming | SSE `stream: true` | Chat answers arrive word by word |
| Vision | Images in messages (data URLs) | Page screenshots and tester-attached screenshots |
| CLI planner | `ai/agent.py` (Python, `anthropic` SDK or OpenAI-compatible) | Picks approved tools and writes summaries; output validated in TypeScript |

What the AI does: plans extra checks, carries out tasks where fixed selectors fail (login, shopping, the tester's own steps), judges checks with a verdict, suggests UI improvements, summarizes a run, answers questions in the chat (with screenshots), analyses defects for Jira drafts.

How it is kept safe and fast:
- **Guardrails in code, not the prompt**: fixed action set; no irreversible clicks (pay, delete, place order unless a Cash on Delivery order is allowed and Cash on Delivery is chosen), no logging out, no leaving the site; passwords only through `{{username}}`/`{{password}}` placeholders (the model never sees values); payment fields never filled; page text marked as untrusted.
- **Speed**: screenshots only when they help (`QA_AGENT_SCREENSHOT`), local models warmed up at run start, planning in the background, hints that interrupt a running model call, smaller images; text-only steps on the fast tier; a **decision cache** (`app_ai_decisions`, per workspace and site): the same goal on an identical page after the same steps reuses the earlier decision without a model call (not when tester hints are in play; a reused decision that is refused is forgotten; `QA_AI_CACHE=0` turns it off, entries expire after `QA_AI_CACHE_DAYS`); a per-run call budget (`QA_AGENT_MAX_CALLS`, default 150). Every call is logged with its model, tier, time and whether it came from the cache.
- **Self-healing locators** (CLI workflows): a working selector's element is remembered (role, name, label, text, test id, placeholder); when the selector stops matching, the element is found again by role+name → label → text → test id → placeholder → AI, and each healing is reported as a "Needs Review" finding (no score penalty) so the selector gets updated. The memory is kept per project in `<out>/locator-memory/`.
- **Tester in the loop**: chat messages take over the AI's task; the AI asks for help when stuck and asks for form values; "rerun" from the chat.

### 4.7 Security testing
| Technology | Use |
|---|---|
| **OWASP ZAP** (`ghcr.io/zaproxy/zaproxy:stable`, in Docker) | Passive baseline scan (1-minute spider, no attacks), started at the beginning of a run, retried at the end if starved |
| Header and cookie checks | CSP, clickjacking, X-Content-Type-Options, HSTS, cookie flags |
| Traffic checks | Internal error text in responses, failures returned as HTTP 200, wildcard CORS on account APIs, mixed content, secrets in URLs, login over HTTP, tokens in localStorage |
| CLI static rules | Hard-coded secrets, `eval`, `new Function`, and similar patterns |

### 4.8 Integrations and reporting
| Technology | Use |
|---|---|
| **Jira Cloud REST API v3** + Atlassian Document Format (ADF) | Bug drafts reviewed by a person, then pushed with evidence attachments; a mock Jira server for local use and tests |
| **PDF** via Playwright `page.pdf()` from HTML templates | One QA Issue Report per defect (eight sections), and one full-run PDF with a cover page, security table and UI review |
| DevTools-style panels | Console and Network images rendered for each defect |
| Annotated screenshots | Red box and banner around the failing element |

### 4.9 Infrastructure and DevOps
| Technology | Version | Use |
|---|---|---|
| **Docker Desktop** | 29.10 | Postgres, Redis, ZAP, isolated runner containers |
| **Docker Compose** | — | `docker-compose.yml` for Postgres (`127.0.0.1:15432`), Redis (`127.0.0.1:16379`) and an S3-compatible evidence store (SeaweedFS 3.97, `127.0.0.1:8333`; MinIO no longer publishes community images) |
| **AWS SDK for JavaScript** (`@aws-sdk/client-s3`) | 3.1184 | Evidence upload/restore/retention against any S3 API (the local store, or S3 in production) |
| Runner image | `docker/Dockerfile.runner` on `mcr.microsoft.com/playwright:v1.65.1-noble`, built by `npm run build:runner` from a staged copy (cloud-synced folders hold placeholder files Docker cannot read) | The step sandbox and its egress proxy |
| **npm workspaces** | — | Monorepo: `apps/*`, `packages/*`, `demo-app` |
| **GitHub** + **GitHub Actions** | — | Repository and CI workflow (typecheck, tests, QA run, evidence checks, artifact upload) |
| Git | — | Conventional commit messages (`feat:`, `fix:`, `test:`, `docs:`) |

### 4.10 Testing and quality
| Tool | Use |
|---|---|
| **Node.js test runner** (`node:test`) with `tsx` | 93 tests: unit, integration (API + database + queue), end-to-end runs |
| **TypeScript compiler** (`tsc --noEmit`) | Type checking of orchestrator and web app |
| Test fixtures | Fake shops (`shop-site`, `odd-shop`, `forever-shop`) reproducing real site behaviour (missing `name` attributes, server time-outs, misspelled API keys) |
| Mock services | Scripted mock LLM (OpenAI-compatible, streaming), mock Jira, mock OIDC provider |
| **PyMuPDF** | Checking generated PDFs (pages, text, no leaked values) |
| `demo-app` | Fastify demo site with seeded bugs and a "fixed" mode for retest checks |

## 5. Main systems (modules)

| System | Files | Role |
|---|---|---|
| Intake | `app/intake.ts` | Probes the URL (SSRF-safe), asks questions, builds the plan, handles chat commands (`start`, `rerun`, hints, form values) |
| Run worker | `apps/worker/src/jobs.ts`, `packages/runner/src/live-run.ts` | Executes a run. `live-run.ts` holds the order of the stages; each big stage has its own file beside it: `live-explore.ts`, `live-ai.ts`, `live-functional.ts`, `live-performance.ts`, `live-api.ts`, `live-security.ts`, `live-evidence.ts`. What they share is typed in `live-context.ts` |
| AI agent | `app/agent.ts` | Observe → ask model → validate → act loop with guardrails |
| Chat assistant | `app/assist.ts` | Streamed AI answers, image uploads, cancel/supersede |
| Evidence | `app/evidence.ts`, `annotate.ts`, `panels.ts`, `scrub.ts` | Plain-language defect titles, screenshots, console/network panels, secret removal |
| UI review | `app/uireview.ts` | Measurements, rules and AI suggestions per page |
| Security | `app/websec.ts`, `executor.ts` | ZAP in Docker, header/cookie/traffic checks, Docker status |
| Reports | `app/pdf.ts`, `app/report-html.ts`, `app/jira.ts` | PDFs, Jira drafts and push |
| Accounts and secrets | `app/auth.ts`, `app/security.ts`, `app/vault.ts`, `app/oidc.ts` | Sessions, roles, scrypt passwords, AES-256-GCM vault, SSO |
| Live bus | `app/bus.ts` | Redis pub/sub (or in-memory) for live events |
| CLI pipeline | `cli.ts`, `pipeline.ts`, `plan.ts`, `detect.ts`, `runners/*`, `score.ts`, `store.ts`, `memory.ts`, `fingerprint.ts`, `report.ts` | Repository QA, scoring, defect history |
| Discovery and catalogs | `discovery/*`, `catalog/*` | Crawl a site, record its pages/forms/flows, generate and version a test catalog |

## 6. Security and privacy model

- **Scope first**: runs (and the ZAP scan in them) only start against sites on the workspace's allowed list (`app_scope_domains`), each confirmed by an owner or admin, in the intake chat or in Settings; members cannot add sites. The worker checks the list again before running. Private and internal hosts are blocked unless explicitly allowed; only the target's host (and allow-listed hosts) can be reached.
- **Action policy** (`packages/core/src/policy.ts`): every action the AI proposes is classed `read`, `safe`, `risky` or `blocked` before it runs. Risky (a Place Order click) needs the run's approval (the tester's Cash on Delivery opt-in) and Cash on Delivery selected; blocked is never allowed: pay, enter card/UPI/bank details, delete or deactivate, log out, leave the site. Approvals come from the plan, so the model cannot grant itself one.
- **Secrets**: test accounts and test data live in an encrypted vault (AES-256-GCM, key in `QA_VAULT_KEY`); values are decrypted only inside the worker, never sent to the model or the browser UI, and removed from steps, logs, HAR, screenshots' text and reports. Values the tester types for forms are treated the same way.
- **Central redaction** (`packages/core/src/redaction.ts`): a run registers its secret values when it starts and forgets them when it ends. Every exit passes through the same `redactText` / `redactDeep`: live events (before they are stored or published), evidence uploads (text files), AI prompts (`packages/ai`), process logs (console of the API and worker), and Jira exports. Known secret patterns (API keys, bearer tokens, password/token fields) are removed everywhere.
- **Evidence retention**: with `QA_S3_ENDPOINT` set, a run's folder is uploaded to object storage when it ends (text redacted, `QA_EVIDENCE_MAX_FILE_MB` / `QA_EVIDENCE_MAX_RUN_MB` limits, recorded in `app_evidence`), restored on demand when the local copy is gone, and deleted after `QA_EVIDENCE_RETENTION_DAYS` by the janitor; stored live events are pruned after `QA_EVENT_RETENTION_DAYS`.
- **Accounts**: scrypt password hashes with per-user salt, HttpOnly session cookies (Secure on HTTPS), CSRF protection (custom header + Origin check), login throttling, roles, audit log.
- **AI**: model text shown to users passes output guardrails; actions are validated in code; page content is treated as untrusted data.
- **Isolation** (`packages/runner/src/isolation`): pipeline steps run through a `Runner` (`start` → `exec` / `collectEvidence` → `stop`). Tiers: **local** (child process, not isolated, development/CI), **docker** (default for the run API) and **microvm** (Firecracker, stub until a Linux/KVM host). A Docker sandbox is a fresh internal network with no route out, an egress proxy container as the only exit, per-run volumes (no host mounts, no Docker socket; files move with `docker exec` / `docker cp`), and a job container that is non-root, read-only, capability-free, `no-new-privileges`, under Docker's default seccomp profile, with memory (no swap), CPU, process and open-file limits. `stop()` removes all of it; a janitor (worker start, then every 10 minutes) removes anything left by a crash, including ZAP containers.
- **Live runs** (`isolation/run-browser.ts`, `browser-box.ts`): the run's browser, Lighthouse's, Browser Use's and the regression check's all open inside the sandbox; the worker drives them from outside through a tunnel (`docker exec` on one computer, an internal network in production). The AI keys, the database login and the app's code stay out of it. What the worker itself fetches (link checks, headers) is not sandboxed. `QA_RUN_SANDBOX` = `auto` (default: when the sandbox cannot be used, the browser runs on this computer and the run says why), `required` (such a run does not start) or `off`. The sandbox may reach any public address on web ports, since a site's own hosts are not known beforehand.
- **Egress control**: the proxy allows only the run's scope hosts and ports, checks every resolved address again (a public name pointing at a private address is refused), never allows cloud metadata addresses (`169.254.169.254`, `metadata.google.internal` …), and logs every decision; blocked connections are listed in the run folder (`egress-blocked-<step>.jsonl`) and in the step's limitations.
- **Orders and payments**: never paid; a Cash on Delivery test order only when the tester allows it.

## 7. Methodology

- **Incremental, test-first delivery**: each feature came with tests (fixtures that reproduce the real site's problems), the full suite was run on a separate test database before every commit, and features were committed as separate conventional commits.
- **Evidence over claims**: a defect is only reported with proof (request, response, console lines, screenshot, HAR); a missing test is never counted as a pass; uncertain results are marked "review".
- **Guardrailed AI ("the model proposes, the code decides")**: the AI picks from a fixed action set; every proposal is validated; fixed checks confirm what the AI says it did.
- **Deterministic where possible**: fixed rules first, AI as a fallback or an addition; catalogs are versioned and canonicalised so the same site gives the same tests.
- **Human in the loop**: the tester can watch every run live, take over the AI from the chat, answer its questions and form requests, and must approve risky actions (orders) explicitly.
- **Measure, then optimise**: timings recorded for every stage and model call; changes (screenshot policy, image size, warm-up, parallel work) were chosen from measurements on the real hardware.
- **Privacy by default**: secrets never leave the server; personal values are hidden in chat and reports.
- **Retest semantics**: defects are fingerprinted; a defect is resolved only after a passing retest, and a returning one is marked as a regression.

## 8. Configuration (main environment variables)

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | PostgreSQL and Redis |
| `APP_ORIGIN`, `QA_BACKEND_URL` | Web app address; where the web app forwards `/api` |
| `QA_VAULT_KEY` | Vault encryption key (in `.env`, never committed) |
| `QA_LLM_BASE_URL`, `QA_LLM_MODEL`, `QA_LLM_API_KEY`, `QA_LLM_REASONING_EFFORT`, `QA_LLM_TIMEOUT_S` | AI model (the vision tier; `QA_LLM_VISION_*` overrides) |
| `QA_LLM_FAST_MODEL`, `QA_LLM_FAST_BASE_URL`, `QA_LLM_FAST_API_KEY`, `QA_LLM_FAST_REASONING_EFFORT` | Fast text tier (off when `QA_LLM_FAST_MODEL` is unset) |
| `QA_AI_CACHE`, `QA_AI_CACHE_DAYS`, `QA_AGENT_MAX_CALLS` | Decision cache on/off and lifetime (14 days); AI calls per run (150) |
| `QA_WEB_WATCH` | Visible browser window (on this computer, not in a sandbox) |
| `QA_RUN_SANDBOX`, `QA_SANDBOX_MEMORY_MB`, `QA_SANDBOX_CPUS` | Sandbox of a live run's browser: `auto`, `required`, `off`; its memory (2048) and CPUs (4) |
| `QA_BROWSER_BOX_URL`, `QA_BROWSER_BOX_TOKEN` | Production: the container the runs' browsers open in, and its password |
| `QA_TRACE` | Which runs keep their Playwright trace: `on-failure` (default), `always`, `off` |
| `QA_AGENT_SCREENSHOT`, `QA_AGENT_BUDGET_S`, `QA_TESTER_BUDGET_S`, `QA_AGENT_HELP_WAIT_S`, `QA_INPUT_WAIT_S` | AI behaviour and time budgets |
| `QA_WEB_RUN_LIMIT_S`, `QA_WEB_RUN_MAX_S` | Run time limit and cap |
| `QA_ISOLATION_TIER`, `QA_RUNNER_IMAGE`, `QA_EGRESS_PROXY`, `QA_JANITOR`, `QA_JANITOR_MIN` | Force a runner tier; runner image; egress proxy for the local tier (`0` = off); janitor on/off and interval |
| `QA_WEB_CONCURRENCY`, `QA_PROJECT_CONCURRENCY` | Runs at a time per worker (default 1) and per site (default 1) |
| `QA_RUN_ATTEMPTS`, `QA_RUN_MAX_RECOVERIES` | Executions per run for retryable errors (default 3); times a stalled run is picked up again before it ends as interrupted (default 2) |
| `QA_ZAP`, `QA_DOCKER_CHECK_S` | Security scan switch and Docker wait |
| `QA_WEB_RUNS_DIR`, `QA_WEB_UPLOADS_DIR` | Evidence and upload folders |
| `QA_S3_ENDPOINT`, `QA_S3_BUCKET`, `QA_S3_REGION`, `QA_S3_ACCESS_KEY`, `QA_S3_SECRET_KEY` | Evidence object storage (off when unset; `http://127.0.0.1:8333` with `docker compose up -d s3` locally) |
| `QA_EVIDENCE_MAX_FILE_MB`, `QA_EVIDENCE_MAX_RUN_MB`, `QA_EVIDENCE_RETENTION_DAYS`, `QA_EVENT_RETENTION_DAYS` | Evidence limits (100 / 500 MB) and retention (30 / 30 days) |
| `QA_SCREENCAST_FPS` | Live screen frames per second (default 4, max 15) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Single sign-on |
| `QA_API_KEY` | Machine (CLI/CI) API |

## 9. Development environment

Windows 11, Node.js 24, Python 3.14, Docker Desktop 29.5, Ollama 0.40, GTX 1650 Ti (4 GB) with 8 GB RAM. Ports: web 3000, API 8080, Postgres 15432, Redis 16379, Ollama 11434.

## Version pinning

Every external dependency is pinned to an exact version (no `^` ranges) in each `package.json`, and `.npmrc` sets `save-exact=true` so `npm install <pkg>` keeps it that way. `package-lock.json` is committed; Docker images install with `npm ci`. Upgrades are deliberate: bump the version, run the tests, commit.
