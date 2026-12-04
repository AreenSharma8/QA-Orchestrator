# QA Orchestrator

An agentic QA tool for **authorized** websites and repositories. It detects the stack, builds a **bounded test plan from an approved tool catalog**, runs browser, API, static and passive-security checks (in disposable Docker containers when available), captures real evidence (screenshots, network calls, console output, recordings), remembers past defects, scores the result, and writes a self-contained HTML/PDF report.

> **Status:** a working first vertical slice. [docs/STATUS.md](docs/STATUS.md) lists exactly what has been executed and verified, and what has not. Nothing in this repo claims a feature works unless it was run.

## What it does

- **Scope first.** A run needs an authorization attestation and an explicit host allow-list. Out-of-scope and private/internal hosts are blocked (including browser sub-requests). Only safe API methods (GET/HEAD/OPTIONS) are executed.
- **Stack detection** from manifests (Node/TypeScript/Express/React/Next/Vue/NestJS/Fastify, Python). Unsupported stacks (Go, Rust, Java, Ruby, PHP) are reported as *not tested*, never silently skipped.
- **Bounded plan.** Tools come from a fixed catalog with typed arguments, timeouts and allow-listed scripts. An optional LLM may only *choose and order* catalog tools; it can never add a tool or run a command.
- **Runners:** Playwright (one window, one tab; desktop/tablet/mobile fit, console, network with status codes, accessibility smoke, page speed, form and login flows), API expected-vs-actual checks with latency, static pattern scan with file and line, passive security baseline (+ optional OWASP ZAP baseline), allow-listed project scripts.
- **Evidence.** Screenshots (taken at the moment of failure), Network and Console panel captures, traces, a session recording, raw tool output. Findings link to real files; the LLM can not invent evidence.
- **Discovery first.** `discover` explores the real site (pages, forms, buttons, links, API calls, login-protected pages, page states, the shop flow) and records evidence; nothing is assumed.
- **Fixed test-case catalog.** Test cases are generated from that inventory by fixed rules, reviewed, approved and then reused unchanged on every regression run. A changed site produces a proposal with a diff; the baseline only changes when you approve it.
- **Defect memory.** Stable fingerprints plus similarity search (PostgreSQL + pgvector, or a local file store). A defect is *resolved* only when a later run executes the same check and it passes.
- **Deterministic quality score** (0-100) computed only from the outcomes of the approved test cases with fixed weights; the same outcomes always give the same score (shown with an inputs hash). Flaky, blocked and skipped cases are reported and never move the score. It is a quality signal, not a security certification.
- **Reports:** one self-contained HTML file (screenshots embedded) and a PDF.

## Quick start

Requires Node 24+. Python 3.10+ is only needed for the optional LLM agent. Docker is only needed for isolated mode, Postgres and Redis.

```powershell
npm install
npx playwright install chromium
npm run typecheck
npm test
```

Run the seeded-bug demo (a small Express app with known defects; local process mode, **not isolated**):

```powershell
npm run demo -- --start --allow-private --authorized-by "my local demo"
```

`--start` launches `demo-app` on `localhost:4010`; `--allow-private` is the explicit opt-in needed to test localhost. The report path is printed (`runs/<run-id>/report.html` and `report.pdf`).

Retest after a simulated fix (`FIXED=1`, revision labelled `demo-fixed`):

```powershell
npm run demo:fixed -- --start --allow-private --authorized-by "my local demo"
```

Fixed defects become *resolved*; the ones that were not fixed stay open.

## Repository layout

| Path | Purpose |
|---|---|
| `orchestrator/src/` | TypeScript control plane: scope guard, detection, planner, executor, runners, memory, score, report, API, queue |
| `orchestrator/src/runners/` | Playwright, API, static, security, project-script runners and the tester panel |
| `orchestrator/src/discovery/` | Website discovery: crawl, page inventory, form/validation states, shop flow, safety guard |
| `orchestrator/src/catalog/` | Test-case catalog: structure hash, deterministic generator, store/diff/approve, outcomes and the deterministic score |
| `orchestrator/src/app/` | Web-app API: accounts, roles, workspaces, OIDC single sign-on, encrypted vault, conversational intake |
| `web/` | Next.js workspace UI: 3-pane workspace, run history, settings and vault |
| `ai/agent.py` | Optional LLM tool-calling agent (plan selection and evidence-bound summary) |
| `db/schema.sql`, `db/app.sql` | PostgreSQL + pgvector schema (runs, defects, catalogs) and web-app tables |
| `docker/`, `docker-compose.yml` | Non-root runner image; Postgres (pgvector) and Redis |
| `.github/workflows/qa.yml` | PR/commit workflow: typecheck, tests, QA run at the exact SHA, evidence assertions, artifact upload |
| `demo-app/` | Seeded-bug demo target |
| `targets/` | Example target: configs, written test cases, test-data template |
| `orchestrator/test/` | Unit tests (scope, fingerprints, lifecycle, score, guardrails, queue, test data) |

## Discovery, fixed test-case catalog and deterministic score

Regression runs use a **fixed, approved catalog** of test cases, so the same site gives the same tests and the same score.

```powershell
# 1. Explore the site in one tab (logged out; add --account admin to also explore the logged-in state with your test data)
node --import tsx orchestrator/src/cli.ts discover --config targets/<site>/qa.config.json --authorized-by "<who authorized this>" --allow-hosts <api host>,*.cdn.com
# 2. Turn the inventory into a site-specific catalog (deterministic rules) and review it
node --import tsx orchestrator/src/cli.ts catalog generate --site targets/<site>
node --import tsx orchestrator/src/cli.ts catalog show --site targets/<site>
# 3. Approve it as the baseline
node --import tsx orchestrator/src/cli.ts catalog approve --site targets/<site> --approved-by "<your name>"
# 3b. (optional) open the test cases as a readable page before running them
node --import tsx orchestrator/scripts/catalog-view.ts targets/<site>/catalog/catalog.v1.json test-cases.html
# 4. Run the approved catalog (public cases only, or all cases with testdata.local.json; add --watch to see it in Chrome)
node --import tsx orchestrator/src/cli.ts run --catalog --config targets/<site>/qa.config.json --cases public --authorized-by "<who>"
```

- **Discovery** records each page (URL, purpose, status, redirects), its forms and fields, buttons, links, dropdowns, checkboxes, the API calls it makes, which pages need login, and whether content changes between two loads (dynamic). It submits the login and sign-up forms empty and with a malformed email to record the validation state, and, for shops, opens a product, reads its size/colour options, adds one item to the test account's cart, reads the cart and the checkout form. It never clicks Place order, Pay, Buy, Confirm or Delete, and it removes the cart item again when a remove control exists. Screenshots and DOM summaries are saved; anything it cannot reach or decide is listed as a question.
- **Catalog** (`targets/<site>/catalog/`): every case has an id, page, feature, preconditions, steps, expected result, category, severity, fixed weight and version. Ids and contents are derived from the inventory, so the same inventory always gives a byte-identical catalog (same hash). `catalog generate` reuses the approved version when nothing changed, and otherwise writes `catalog.proposed.json` and prints a diff (added, removed and changed cases). The approved baseline only changes on `catalog approve`; an approved file edited by hand is rejected (hash check).
- **Execution** follows the saved steps with fixed time limits, locale and timezone, and a fixed retry policy: a failed page or flow is run once more, and a case that disagrees between the two attempts is reported as **flaky**. Cases whose flow stopped earlier are **blocked**; cases not run in this mode are **skipped**. The AI planner is not used in catalog mode.
- **Score (formula det-1):** category score = 100 x passed weight / (passed + failed) weight; overall = 0.35 Functionality + 0.30 Bugs/Reliability + 0.25 Security + 0.10 UI/UX over the categories with evaluated cases. Weights: critical 10, high 5, medium 3, low 1. Blocked, skipped, flaky and inconclusive cases lower coverage, never the score. The report prints an inputs hash (catalog + every case status): equal hashes always mean equal scores. A run is compared with the previous run of the same catalog, and called *comparable* only when the execution fingerprint (catalog, tool code, browser, isolation, window mode, hosts, retries, case mode) is identical.
- The older findings-based number is still shown as a *findings index (legacy)*; it is not the QA score.

**Generated test groups** (only for what discovery actually found): page checks per public and logged-in page (load, console, network, speed as the median of 3 loads, accessibility, fit at desktop/tablet/mobile); login-protected redirects; navigation links; the login form (empty, malformed email, and the 4-case valid/wrong matrix); the sign-up form (empty and the 8-case valid/invalid matrix of name, email and password); the shop flow (listing, product page, size options, size required, add to cart, cart contents, cart total = subtotal + shipping, checkout, address fields, payment options); the APIs the pages call; and security headers and cookies.

**End-to-end user journey (`J-USER-JOURNEY`)**: sign up with a fresh account, log out, log in with the same details, open the home page and scroll it fully (images, network and console captured), click the product, choose a size, add to cart, open the cart, continue to checkout, fill the delivery address and select the payment type. With `catalog generate --allow-place-order` it also places the order with **Cash on Delivery only** and clicks **Track Order** on the orders page. This creates a real order on every run, so it is off by default; payment by card or Razorpay is never automated.

**Hard and soft checks:** a step the rest of a flow depends on (for example "the product page opened") stops the flow and later cases are *blocked*; an observation (images loaded, cart total, cart contents) only fails its own case, with a screenshot, and the flow continues.

**Answering discovery's questions:** put extra pages or pages to skip in `targets/<site>/catalog/clarifications.json` (`{ "extraSeeds": ["/page"], "ignorePaths": ["/page"] }`) or add `--account <name>` for logged-in pages, then run `discover` again. Discovery also records page states (validation errors, logged-in landing, empty and populated cart) with screenshots.

**Versions:** the catalog has a version (v1, v2, ...) and so does every case: an unchanged case keeps its version and a changed one is bumped. Pending proposals and their diff are shown in the run report until approved; approved catalogs are mirrored to the `test_catalogs` table when `DATABASE_URL` is set.

## Isolated mode (Docker)

```powershell
npm run build:runner
npm run demo -- --start --allow-private --isolation docker --authorized-by "my local demo"
```

Each tool runs in its own `docker run --rm` container: non-root, read-only root filesystem, `--cap-drop ALL`, `no-new-privileges`, memory/CPU/pids limits, a wall-clock timeout, and the repository mounted read-only. Browser egress is filtered to the declared scope. Add `--zap` for the OWASP ZAP **baseline** (passive) scan.

> The runner image contains a copy of the code from its last build. Rebuild it (`npm run build:runner`) after changing runner code.

## History and queue

```powershell
docker compose up -d
$env:DATABASE_URL = "postgres://postgres:qa_local_only@127.0.0.1:15432/qa"
$env:REDIS_URL    = "redis://127.0.0.1:6379"
```

Without `DATABASE_URL` history is a local JSON file store (`data/history`); without `REDIS_URL` the API uses an in-process queue. Retrieval combines exact fingerprint matching with cosine similarity over a **feature-hashing embedding**, which is a placeholder: replace `embed()` in `orchestrator/src/memory.ts` with a real embedding model and change `vector(128)` to match. Similarity is a retrieval signal, not proof of the same defect.

## Web workspace

A browser UI for the same engine, built in the order of the product blueprint's 4-week roadmap. **All four weeks are done:** sign-in, workspaces, roles, single sign-on, the encrypted credential vault and the conversational intake (Week 1); a BullMQ run worker, the live browser stream, HAR capture with payloads and the network inspector (Week 2); the guarded AI agent loop on a local vision model and annotated error screenshots (Week 3); Jira bug-report drafts, push to Jira with the screenshot and HAR, a mock Jira and the exported-tickets log (Week 4).

```powershell
docker compose up -d postgres redis
$env:DATABASE_URL = "postgres://postgres:qa_local_only@127.0.0.1:15432/qa"
$env:REDIS_URL = "redis://127.0.0.1:6379"   # optional: without it runs use an in-process queue
$env:APP_ORIGIN = "http://localhost:3000"
npm run serve -- --port 8080   # API + run worker; also needs QA_VAULT_KEY (put it in .env, see .env.example)
# optional: run the worker separately (set QA_WEB_WORKER=0 on serve)
# npx tsx orchestrator/src/cli.ts worker
npm run web:dev                # UI on http://localhost:3000
```

The first visit creates the owner account and the first workspace.

| Area | What it does |
|---|---|
| **Accounts and roles** | Owner, admin and member per workspace. Passwords are hashed with scrypt; the session cookie is HttpOnly and SameSite=Lax and only its SHA-256 is stored. Every state-changing call needs a custom CSRF header and a matching Origin. Failed sign-ins are throttled. Admins invite people with a temporary password (changed at first sign-in) or as SSO-only. |
| **Single sign-on** | OpenID Connect authorization code flow with PKCE, state and nonce; the ID token is verified against the provider's JWKS (issuer, audience, expiry). Only invited people can sign in, and only with a provider-verified email. Set `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`; tested against a mock provider. |
| **Workspaces** | Members, vault and sessions are separate per workspace; switching is checked against membership. |
| **Vault** | Test credentials are encrypted with AES-256-GCM (`QA_VAULT_KEY`, bound to workspace and name). The UI and API only ever show a masked hint. |
| **Conversational intake** | Paste a URL; the server loads it once (SSRF-safe: private addresses blocked, DNS checked, redirects re-checked), reports what it found (login, sign-up, cart, checkout, payment scripts, client-rendered app), and asks 2-4 questions plus an authorization confirmation: which flows, which test account, whether a Cash on Delivery order may be placed, and anything specific to check. The questions come from fixed rules, not from a model. Credentials typed in the chat go straight into the vault. |
| **Workspace layout** | 12-column grid: chat and live checklist (25%), browser viewport with the Intake → Plan → Act → Verify → Report stages (42%), network inspector and Jira draft (33%). Panes scroll independently; built for 1280 px and wider. |
| **Run queue** | Start puts the session on a BullMQ queue in Redis (two attempts for runner start-up failures, 15-minute hard limit, one run at a time by default). Cancel stops a run between steps. Without Redis an in-process queue is used. |
| **Live run** | Headless Chromium follows the confirmed plan: opens the site, scrolls each page, checks images, visits up to four site links (skipping ones that redirect to a page already checked), finds the login form and signs in with the vault account, then product → size → Add to cart → cart. It stops at the cart, never clicks anything that looks irreversible (place order, pay, delete), and never leaves the target site. |
| **Live viewport** | Browser frames streamed from the Chrome DevTools Protocol screencast over server-sent events (~8 frames/s), with the current URL, a step log, a red "Screenshot captured" callout when a defect appears, and a run summary. |
| **Network inspector** | Every request as it happens: method, path, status, time; filters All / Fetch-XHR / Errors; 5xx in red. Bodies stay collapsed until a row is clicked; the first server error opens by itself and shows its response body, payload and headers. |
| **HAR and evidence** | A full HAR with request and response bodies for each run (Download HAR), defect screenshots, and the final page. Cookies, auth headers, test-account values and token-like JSON fields are removed before anything is stored or streamed. |
| **Defects** | HTTP 5xx, 4xx on pages and API calls (401 excluded), failed requests, console errors, uncaught exceptions, broken images, a failed login with the test account, a cart with no total, and slow pages (network not settled within 10 s, naming the slowest request). |
| **AI agent (Plan → Act → Verify → Report)** | A local vision model (default Ollama `qwen3.5:4b`, any OpenAI-compatible provider via `QA_LLM_*`) sees the page as a numbered element list plus a screenshot. **Plan:** it proposes up to 3 extra checks that can be confirmed by looking, without buying or submitting anything. **Act:** where the fixed rules found no login form or no product / Add to cart button, it tries the same goal its own way; its "done" only counts when a fixed check agrees (password field gone; cart with a total). **Verify:** your expectation from the intake and the planned checks get a pass/fail/unclear verdict; a fail becomes a defect marked "AI verdict, review" with the element highlighted. **Report:** a short summary written by the model, replaced by a rules-based one if it fails the guardrails. |
| **Agent guardrails** | Only click / fill / scroll / goto / done / verdict / give-up, each checked before it runs: no clicks on anything irreversible (place order, pay, delete) or off-site links, `goto` only on the same site, test accounts only through `{{username}}` / `{{password}}` placeholders (the real values are removed from every prompt), password fields take only the placeholder, at most 8 steps per goal and 8 minutes per run, page text framed as untrusted. Model text shown to people is checked for length, URLs, commands and instruction-like content; whatever is dropped is listed. With the model offline the run finishes on the fixed rules and says why. |
| **Saved test data** | Settings → *Test credentials & test data*: give any value a name (`address.pincode`, `phone.number`, `promo.code`, `admin.password`). Every AI run in the workspace can type it as `{{address.pincode}}`; the model gets the list of names and kinds only, the value is filled in by the runner and removed from prompts, steps, network logs and the HAR. Saved passwords go only into password fields, and password fields take only saved passwords. |
| **Annotated screenshots** | Each defect screenshot has a red banner naming the defect and a red box around the element involved: the broken image, the visible error message, the login form, the element the agent pointed to, or the last clicked element for a failing request. Visible error messages (alerts, error toasts, inline errors) are defects of their own. |
| **Jira drafts (QA Issue Report)** | When a run ends, each defect gets a report in eight sections: **1** Issue Summary (one sentence, e.g. "GET /api/product/list returns HTTP 200 with a failure body after 12.2 s"), **2** Environment (application URL, browser and version, test environment, scan timestamp, build / commit ID if the site exposes one), **3** Reproduction Steps, **4** Expected vs Actual, **5** Technical Evidence (the network request with its response body and initiator script, console errors from the 30 s around it, and the server-side request IDs such as `x-vercel-id` to find the server log), **6** Screenshot & Trace, **7** Root Cause Analysis (probable cause, related source file, confidence) and **8** Suggested Fix (with a test that proves it). Sections 7-8 come from the local AI model when its answer passes the guardrails (file names must appear in the evidence), otherwise from fixed rules; **Analyse with AI** re-runs it. Each report gets an ID like `QA-2026-0001`. The pane shows it as a report card; *Edit text* changes it before pushing. |
| **Login, sign-up if needed, home page** | With a test account from the vault, the runner logs in. If the site answers that the email is not registered (e.g. "User doesn't exist") and the intake allowed it, it opens the sign-up form ("Create account" switch, sign-up link, or /register), fills name, email and password (the name comes from `<label>.name` next to `<label>.username` in the vault), submits, then logs in with the same details (if the site signs the new account in by itself, the session is cleared first so the login is really tested), and opens the home page. A "wrong password" answer never triggers a sign-up; failures are reported with the site's own message. Steps are labelled *Step 1 · Log in*, *Step 2 · Sign up*, *Step 3 · Log in with the new account*, *Step 4 · Home page*. |
| **PDF reports** | The main action in the report pane is **Download PDF report**: the defect's QA Issue Report in the same eight sections, on A4 pages with page numbers, the three screenshots embedded full width, the console log and the HAR summary. **All defects of this run (one PDF)** adds a cover page (target, run, counts, issue list with priorities). PDFs are kept in `runs-web/<session>/reports/` and each draft records when it was saved; unsaved edits are saved first. Push to Jira is still there as a secondary action. |
| **Create the account first** | The intake's sign-up question has a third answer, *Create the account first*: the runner opens the login page, clicks the "Create account" switch (or sign-up link / page), fills name, email and password, submits, goes back to the login page, logs in with the same details and opens the home page (*Step 1 · Create the account*, *Step 2 · Log in*, *Step 3 · Home page*). If the site says the account already exists it carries on with the login. |
| **Watch a run** | Start the API with `QA_WEB_WATCH=1` and every web run opens in a visible, maximized Chrome window (Playwright's Chromium if Chrome is not installed), slowed down, with each field typed key by key, so you can follow the clicks and inputs. Passwords show as dots in the field; they are still removed from steps, logs and the HAR. |
| **Chat with the AI** | Outside a run, messages in panel 1 get an AI answer about the session (plan, results, defects) and any attached screenshots. The message is acknowledged at once (an "AI" reply with a live status such as *Looking at your image…* and a timer), the answer streams in word by word, and **Stop** ends it. Each answer shows its timing: acknowledged, first words, total, and every stage. |
| **Attach screenshots** | 📎 next to the message box, drag and drop, or paste (Ctrl+V): up to 4 PNG, JPG/JPEG or WEBP images per message, with previews you can remove or replace before sending. The browser resizes them to at most 1024 px and turns WEBP into JPEG; the server accepts PNG/JPEG only, checks each file by its content (not its name), allows 8 MB per image and 60 per session, and keeps them in `uploads-web/` (`QA_WEB_UPLOADS_DIR`). During a run, a screenshot sent with a hint goes to the agent along with its own. |
| **Speed** | On a small local vision model the screenshot costs most of the time (measured on qwen3.5:4b: an agent step takes 7.5 s as text, 40 s with a screenshot; a chat answer's first words come after 16 s / 28 s / 43 s at 768 / 1024 / 1280 px). So agent steps send the screenshot only when it helps: checks, after a failed action, or a page without clickable elements (`QA_AGENT_SCREENSHOT` = `auto`, `always`, `never`). The model is loaded while the browser starts and when you focus the chat box; the AI plans its checks while the fixed checks run; its UI-review ideas run alongside the ZAP scan; and a message sent while the model is still thinking stops that call at once. Keep `QA_LLM_REASONING_EFFORT=none` for this model: with thinking on, one step took 57 s and ran out of tokens. |
| **Timing** | Every run records how long each stage took (browser start, site, public pages, sign-up and login, AI checks, security, report), what ran in parallel, the queue wait, and every model call (count, average, text only or with an image, slowest, restarted by a hint): **Timing** tab under the live view. **History → Execution history** compares runs and AI replies over time (`GET /api/performance`). |
| **Form values from you** | When the AI reaches a page with empty form fields during a task (delivery details, contact forms), it lists them in the chat and waits (180 s when someone is watching, `QA_INPUT_WAIT_S`): fill in the small form in the chat, or type the values separated by commas in the order shown (`;` or new lines when a value has a comma; `Label: value` pairs also work), or type `skip` to let it choose. The runner types your values in itself and asks once per form. Your values are hidden in the chat and kept out of logs, prompts, the HAR and the report. Never asked for: passwords (the vault supplies them), search boxes, fields on login or sign-up forms, and payment fields (card number, CVV, UPI), which are never filled. |
| **Direct the AI during a run** | While a run is going, a message in panel 1's chat takes over: the AI stops its current task at once (even mid-thought) and carries out your message as its task; several quick messages run in the order sent, and a newer one replaces what it is doing. Once you have taken over, the AI's own planned checks are skipped, and each batch of your instructions gets at least 5 minutes of AI time (`QA_TESTER_BUDGET_S`). A fixed step that is running (page checks, sign-up, login) finishes first. Steps typed into *Anything specific to check?* ("click…", "go to… then…", several lines) run as a task, not a pass/fail check. When the agent is stuck it asks in the chat and waits for an answer, once per task (60 s when someone is watching, else not at all; `QA_AGENT_HELP_WAIT_S`); that answer continues the same task. The guardrails (no orders, payments or leaving the site) still apply. Outside a run, a new message stops an answer that is still being written and the AI answers the new one. |
| **UI & UX review** | On the login page, the sign-up form, the start page and the home page after login (up to 6 pages): running animations (very long or endless ones), a `prefers-reduced-motion` rule, layout shift (CLS), largest content paint (LCP), fields with only a placeholder, images without alt text, unnamed buttons, `<html lang>`, and a 390 px mobile view (sideways scrolling, tap targets under 32 px), with desktop and mobile screenshots. Suggestions come from fixed rules, plus the local vision model's ideas labelled *AI suggestion, review*. |
| **Security check (OWASP ZAP)** | Flow *Security check* in the intake: an OWASP ZAP baseline scan in Docker (passive, 1-minute spider, no attacks; `QA_ZAP=0` turns it off; the scan starts with the run and works in Docker while the browser does the rest, with a 1-minute spider, at most 3 minutes of passive scanning and up to 8 minutes in all; Docker gets up to 60 s to answer, `QA_DOCKER_CHECK_S`, since a paused Docker Desktop engine is slow to respond; if ZAP cannot run, the report says why), the site's security headers and cookie flags, and checks on the captured traffic (internal error text such as database or stack messages in responses, failures answered with HTTP 200, wildcard CORS on account APIs, mixed content, secrets in URLs, login over plain HTTP, session tokens in localStorage). Duplicates between ZAP and the header check are merged; each finding has its risk, where it was seen, what it means and how to fix it. |
| **One PDF for the whole run** | **Download full report (PDF)** gives one file: a cover with what the test did (sign-up, login, home page), counts and the list of every defect and security finding, then a QA Issue Report per defect, the security findings table and the UI & UX review. Defect titles say where and what in plain words, e.g. *Login page: login does not work — the site shows "Invalid credentials"* or *Home page: server error (HTTP 503) when loading /api/product/list*. |
| **Readable ticket page** | The mock Jira shows each ticket like the QA Issue Report: a report card with numbered sections and evidence boxes, the three screenshots inline under section 6, the console log as coloured lines and the HAR as a table of failing and slowest requests, with a details sidebar. |
| **Evidence images** | Besides the annotated failure screenshot, every defect gets a **Console** view and a **Network** view (failing request selected, response, timing, initiator, request IDs), drawn DevTools-style from the data the run captured (a headless browser has no DevTools window to photograph; the images say so). The run also keeps `console.log` and, when no test-account value was typed, a Playwright `trace.zip` (a trace would store typed passwords in plain text, so it is dropped otherwise). |
| **Push to Jira** | Jira Cloud REST API v3: the issue is created with an Atlassian Document Format description, then the annotated screenshot, the Console and Network views, a HAR cut to the minute around the defect and the console log are attached. A draft can only be pushed once (double clicks do not make two tickets); errors from Jira are shown on the draft and it can be pushed again. Settings → Jira (admins): site URL (https), account email, API token (encrypted, never shown again, kept apart from the test data the AI can use), project key, issue type, labels, and Test connection. |
| **Mock Jira** | `npx tsx orchestrator/src/cli.ts mock-jira --port 8090` serves the same REST v3 calls with Jira's rules (Basic auth, `X-Atlassian-Token: no-check` for attachments, ADF descriptions, project and issue-type checks) and a `/browse/QA-1` page to look at the tickets. Sign in as `qa-bot@example.test` with token `mock-jira-token`, project `QA`; the API needs `QA_ALLOW_PRIVATE=1` to reach it. |
| **Exported tickets, HAR** | *Exported tickets* lists every pushed report with its Jira link, who pushed it and when. Run history has a HAR download per finished run, and opening a run shows its requests in the network inspector. |
| **Run history, settings** | Every session per workspace; vault, members and roles, password change, new workspace, and the browser/viewport profile (desktop, laptop, tablet, mobile). |

Next possible steps: a real Jira Cloud site (only the mock has been used), a larger or faster model for the agent, and checkout flows in the web runner.

## API

```powershell
$env:QA_API_KEY = "<16+ characters>"; $env:QA_WORKSPACES = "$PWD\workspaces"
npm run serve -- --port 8080
```

The web app's API lives under `/api` (cookie sessions) and is turned on when `DATABASE_URL` is set; the machine API below is turned on when `QA_API_KEY` is set. `POST /runs` (Bearer key; body: `project, config, repo, scope{allowedHosts, authorizedBy}`) returns `202 {job_id}`; `GET /runs/:job`; `GET /projects/:p/defects`; `GET /artifacts/:run/...`. Docker isolation is required unless `QA_ALLOW_LOCAL_ISOLATION=1`; private-host scope needs `QA_ALLOW_PRIVATE=1` on the server.

## Testing your own website

1. Copy `targets/kana-by-kavya/` as a starting point and edit `qa.config.json` (base URL, routes, API checks, workflows) and `testcases.json`.
2. Put test accounts and values in `testdata.local.json` next to the config (git-ignored via `*.local.json`; `testdata.example.json` shows the shape). They are exposed to workflows as `QA_SECRET_*` environment variables and used by `fillEnv` steps, so credentials never appear in configs, reports, traces or screenshots (password inputs are masked; traces are disabled for those flows).
3. List every host the page legitimately loads from (API, CDN, payment script) with `--allow-hosts`; wildcards such as `*.razorpay.com` are supported.

Workflow steps: `goto`, `gotoUnlessAt`, `fill`, `fillEnv`, `click` (optional `frame`, optional `waitFor` to wait for a slow API and record its status and timing), `wait`, `expectText`, `expectVisible`, `expectUrlContains`, `expectUrlNot`, `expectCount`, `checkImages`, `pageChecks`, `capturePanel`, and `ifUrlContains` (branching, for example "if login failed, register, then log in again"). Any step can be `optional`; a workflow can be `negative` (invalid-input cases where a 4xx rejection is the expected result and is recorded as an observation).

Only test sites you own or are authorized to test. Use payment *test mode* values only on a site configured with test keys, and run flows that type credentials yourself.

### Watching a run (one window, one tab)

`--watch` opens the real Chrome with a **tester panel** beside the page (a bottom strip on narrow sizes), so the site is laid out next to it and always fits:

- **STEPS**: the current test case, each step PASS/FAIL, and the automation's decisions.
- **NETWORK**: every call with HTTP status (failed calls shown as FAILED) and timing.
- **CONSOLE**: console errors, warnings and exceptions with their text.
- **BUGS**: each bug as soon as it is found.

When a flow sees a failed call, HTTP error or console error, the panel switches to Network, then Console, and a screenshot of each is attached to that flow's findings. Set `QA_DEVTOOLS=1` to also open Chrome DevTools (it shrinks the page).

```powershell
npm run qa:kana:watch        # public cases, no passwords
npm run qa:kana:full:watch   # login/sign-up matrix, home checks and shop journey (needs testdata.local.json)
```

## Optional LLM (provider-configurable)

Planning and summarizing use **tool calling only** (`select_tool`, `submit_summary`). Choose a provider with environment variables (never commit keys; copy `.env.example` to `.env`, which is git-ignored):

```powershell
# Any OpenAI-compatible endpoint with function calling (OpenRouter, Ollama, a hosted gateway, ...)
$env:QA_LLM_BASE_URL = "<base URL ending in /v1>"
$env:QA_LLM_MODEL    = "<model id>"
$env:QA_LLM_API_KEY  = "<key>"                 # optional for local Ollama
$env:QA_LLM_REASONING_EFFORT = "none"          # optional: disable "thinking" on local reasoning models
$env:QA_LLM_TIMEOUT_S = "280"                  # optional: per-call limit
# or Anthropic
$env:ANTHROPIC_API_KEY = "<key>"; pip install -r ai/requirements.txt
```

With no provider configured, or if a call fails or is rejected, the deterministic planner and summary are used and the report says so.

**Guardrails: the model can only do QA work.**

1. *No user-prompt path.* Nothing a user types reaches the model; inputs are built by the pipeline from tool output. `ai/agent.py` accepts only the modes `plan` and `summarize`.
2. *Typed outputs only.* Free text from the model is never shown; only the two tool calls are read, and the catalog validates every planned step. The model may reorder steps but can never remove a check the deterministic plan selected.
3. *Input controls.* Untrusted data is framed as data, input is capped at 60k characters and output at 3k tokens, one call per mode.
4. *Output controls* (`orchestrator/src/guardrails.ts`): notes and summaries that are too long, instruction-like or secret-seeking, contain commands or code not present in the evidence, link to unseen URLs, cite non-existent evidence, or are unrelated to their finding are discarded and replaced by deterministic text. Each drop is listed in the report.

These are layered controls, not a proof; every note sits next to the raw evidence.

## Safety defaults

Authorization attestation required; out-of-scope and private hosts blocked; safe API methods only; secrets redacted from stored text; repository, page and tool output treated as untrusted; the CI job has a read-only token and no secrets. A config's `startCommand` runs only when the operator passes `--start` (never from the API).

## Limitations

The static scan is regex-based (hits are *Potential*); accessibility is a DOM smoke check, not a WCAG audit; there are no visual-regression baselines; the default embedding is lexical; and browser checks cover only configured routes and flows (no crawling). Real LLM calls and the GitHub Actions workflow have not been exercised end to end; see [docs/STATUS.md](docs/STATUS.md).
