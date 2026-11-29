# Status: what is verified and what is not

Verified = executed on this Windows machine (Docker Desktop 29.5.2) on 2026-11-28 and output inspected. Written = code exists but has **not** been executed.

## Verified (executed)

| Capability | Evidence |
|---|---|
| Typecheck | `npm run typecheck` clean |
| Unit tests | `npm test`: 12 pass, 1 skipped (Redis test needs `REDIS_URL`). Covers scope blocking, fingerprint stability, defect lifecycle (resolve only after passing retest; skipped/error never resolve; regression), score rules and Not-assessed handling, plan/catalog validation, summary evidence validation, redaction, stack detection incl. unsupported stacks, queue retry/dead-letter (memory) |
| Stack detection → plan → execute | Demo detected as javascript/express (confidence 0.9); plan `static_scan → project_scripts → security_baseline → api_checks → playwright_browser` |
| Static, passive-security, API, Playwright runners | Buggy demo run: **18 findings**, all 11 seeded bug groups caught; `assert-demo.ts` confirmed every finding's evidence files (screenshots, traces, raw JSON, logs) exist on disk |
| Retest semantics | Run buggy → run `--fixed`: header/cookie/API defects became *resolved* (fix revision recorded); static, `/about` 404, form handler, a11y, overflow correctly stayed *open* |
| History match | Repeat run reports "Same fingerprint seen before" per finding |
| Report | HTML + PDF generated and visually inspected (score, subscores, coverage, confidence, findings, evidence links, comparison, limitations) |
| CI gate script | `assert-demo.ts` passes against a fresh run |

## Verified after Docker became available

| Capability | Evidence |
|---|---|
| Docker-isolated runners | `docker build -f docker/Dockerfile.runner` succeeded; `--isolation docker` run produced the same 18 findings as local mode; report states "docker container (non-root, read-only rootfs, cap-drop ALL, mem/cpu/pids limited)" |
| OWASP ZAP baseline | `--zap`: ZAP (`ghcr.io/zaproxy/zaproxy:stable`) ran passively and its 14 alerts were recorded as *Needs Review* with `zap.json`/`zap.log` evidence. ZAP is launched from the host (it needs Docker) in its own container with `--cap-drop ALL` plus 3 re-added caps and runs as root inside that container (needed to write the bind-mounted report on Windows) |
| PostgreSQL + pgvector | Two runs (buggy, then fixed) persisted via `PgStore`; rows present in `runs`/`findings`; resolved-after-retest and same-fingerprint matches worked from Postgres. Postgres is mapped to host port **15432** (5432/5433 are blocked by Windows port reservations on this machine) |
| Redis queue | `npm test` with `REDIS_URL`: 13 pass, 0 skipped (retry then success; permanent failure visible) |
| HTTP API | Started with Redis + Postgres: 401 without key; repo outside `QA_WORKSPACES` rejected; `POST /runs` -> queued -> done (run score 58, 18 findings) using Docker isolation |

## Written but NOT executed

- **Real LLM calls**: no real provider key has been used (neither OpenCode `deepseek-v4.1-flash-free` nor Anthropic). The provider-agnostic adapter (`ai/agent.py`, `orchestrator/src/llm.ts`) was verified end to end only against a local **mock** OpenAI-compatible server (`orchestrator/test/mock-llm.mjs`): the LLM plan was accepted after catalog validation, and a fabricated evidence citation was discarded in the report. The Anthropic path is syntax-checked only.
- **GitHub Actions workflow**: never run on GitHub (no repo/remote; folder is not a git repo). Local equivalents of each step pass.

## Guardrails (verified against a misbehaving mock model)

Off-topic note, command/code note, fabricated-evidence note and an instruction-injection executive summary were all rejected and replaced with deterministic text, with each drop listed in the report; a valid on-topic note was kept. Unit-tested in `orchestrator/test/core.test.ts`. Whether DeepSeek reliably produces valid tool calls is untested; failures fall back to deterministic output.

## Real LLM runs (local Ollama, qwen3.5:4b)

- OpenCode `deepseek-v4.1-flash-free` was reached with a valid key but answered HTTP 429 *Free usage limit reached*, so it could not be tested.
- `qwen3.8:27b` (17 GB) cannot load on this PC (7.9 GB RAM, 4 GB GPU). `qwen3.5:4b` loads (first load ~4 min; ~26-95 s per call afterwards).
- Full pipeline with qwen3.5:4b: the planner returned valid tool calls (it omitted most steps; the new coverage floor restored them, so all 18 seeded findings were still produced and the CI assertion passed). Across two runs the summary step worked once (guardrails then dropped notes that were flagged) and failed once (no `submit_summary` call -> deterministic summary). Treat a 4B model as unreliable for summaries; failures are safe but the LLM adds little at this size.

## Full-flow automation with test data (written, NOT executed)

Test-data loader, `fillEnv`/`ifUrlContains`/`optional`/iframe steps, instant failure screenshots, in-flow API status capture, and the `kana-by-kavya` full-flow workflows are implemented and unit-tested (18 tests, config/test-data consistency checked). They have **not** been run: an earlier local Docker run of the login mechanism was interrupted, and nothing was run against the live site. The shop selectors (product, cart, checkout, Razorpay iframe) are unverified guesses.

## Single-tab runner, test-case matrix, panel captures (verified on the local demo only)

Verified locally (headless, demo app): one session recording (`session.webm`), tester-panel Network/Console screenshots, `negative` workflows recording a 401 as an expected rejection, per-case network log, observations, and no password in any run file. NOT verified: the real-Chrome `--watch` window (panel positioning with `viewport: null`), and everything against the live site. The 12 login/sign-up cases, home checks and shop journey in `targets/kana-by-kavya/` are written and unit-checked but not yet run; the toast selector (`.Toastify__toast`) and shop selectors are guesses.

## Discovery, fixed catalog and deterministic score (this phase)

**Root causes of the score swings (found in 8 recorded live runs scoring 73, 91, 91, 81, 67, 82, 64, 82):** a different number of checks per run (configs changed between runs), a crashed runner dropping its categories and the score being averaged over what was left, a penalty per finding instead of per test, thresholds next to the real response time (12 s API vs a 10 s client timeout), the AI planner being able to set step time limits, later checks disappearing when an earlier step failed, different run environments, and optional steps with guessed selectors. The score formula itself had no randomness.

**Verified (executed):**
- Unit tests: 31 pass, 1 skipped (Redis). They cover the structure hash, deterministic generation (same inventory gives the same hash), site-specific generation, navigation cases, per-case versions, case statuses (failed, flaky, inconclusive, blocked, skipped), order-independent scoring, the catalog store (approve, reuse, proposal diff, tamper detection) and the irreversible-click guard.
- Original pipeline unchanged: the legacy demo run still finds all seeded bugs with evidence.
- Demo app, earlier catalog (48 cases): 10 repeated runs gave the same score (76), the same case ids, identical statuses, one inputs hash, one environment fingerprint and no flaky cases.
- Live site, public catalog (39 cases, unapproved, verification only): 10 runs gave 76 eight times and 75 twice. The only variation was `P-login-SPEED` going flaky while a second (watched) run loaded the same site; it was named FLAKY and excluded. Fix applied afterwards: page speed is now the median of 3 loads.
- A watched run in real Chrome showed "Please fill **in** this field." where headless Chromium says "fill **out**": browser-native validation text depends on the browser language. Fix applied: native validation is now checked by field state, not wording.
- Demo shop and user journey (sign up, log in with the same details, home scroll, product, size, add to cart, cart, checkout, address, Cash on Delivery, place order, Track Order): runs end to end on the demo; the seeded broken image and cart total bug fail only their own cases (soft checks).
- PostgreSQL: run extras (catalog version/hash, fingerprint, case outcomes, score) round-trip, and approved catalogs are mirrored to `test_catalogs`.

**In progress / not verified:**
- The second 10-run verification (demo catalog v4 with 137 cases, then the live public catalog with the fixes) was still running when this was committed; its results are reported separately.
- Logged-in discovery, the shop flow and the journey on the live site need the owner's test account and have not been run there. Login on the live site currently fails because its backend database times out.
- Place order on a live site is opt-in (`--allow-place-order`, Cash on Delivery only) and has never been run against the live site.

## Web workspace, Week 1 (2026-11-29)

**Verified (executed):**
- `orchestrator/test/app.test.ts` against PostgreSQL (`TEST_DATABASE_URL`): 7 tests pass. They cover owner bootstrap (once only, strong password, CSRF header and Origin required), sign-in and sign-out, wrong password, roles (temporary password must be changed, admins cannot create owners, members cannot manage people, the last owner cannot step down), single sign-on against a mock OIDC provider (PKCE, ID token verified via JWKS; strangers, unverified emails, replayed state, wrong nonce and wrong audience refused), the vault (ciphertext at rest, masked API output, decryption fails if the row is renamed, separate per workspace) and the intake (private addresses blocked, probe findings, the five questions, credentials saved only to the vault, ready, queued, plan frozen once queued, audit entries).
- The rest of the suite is unchanged: 31 pass; Redis and the web-app tests skip without their URLs.
- `next build` succeeds. Uses Next.js 16 instead of 15: Next 15 bundles a PostCSS version with a high-severity advisory; `npm audit` is clean with 16.
- Demo in the browser (1440 × 900): owner account created, intake against foreverfrontend-sigma.vercel.app (one GET: HTTP 200, 435 ms, client-rendered, Razorpay script found), questions answered, plan shown, run queued, run history and settings pages shown. Only console errors were the expected 401s before sign-in.

**Not built or not verified yet:**
- Queued sessions are not executed yet (the worker is Week 2).
- SSO has only been tested against the mock provider, not a real one (Okta, Entra ID, Google).
- The Network and Jira panes are layout only until Weeks 2 and 4.

## Web workspace, Week 2 (2026-11-29)

**Verified (executed):**
- `orchestrator/test/app-run.test.ts` (Postgres, a local test shop, headless Chromium): 3 tests pass both with the in-process queue and through BullMQ on Redis. They check the stream (snapshot, frames, navigation, steps, requests, defects, state), sign-in with a vault account, the journey to the cart, the 500 response with its body and request id, the console error, the broken image, defect screenshots and the final page, file-name and workspace checks on downloads, a HAR with payloads but without the test account, cookies or tokens, cancelling a running session, and the browser-profile setting.
- `orchestrator/test/scrub.test.ts`: 2 tests for removing secrets from text, headers and HAR files.
- Whole suite: 43 pass, 1 skipped (the older Redis queue test reads `REDIS_URL`), run twice in a row. One earlier full run had the first live-run test fail while two browser test files ran in parallel; it did not reappear in the next three runs.
- `next build` succeeds.
- Two live runs against foreverfrontend-sigma.vercel.app from the UI with Redis: frames, requests and steps streamed into the workspace while it ran. Without an account every page redirects to /login. The second run (after fixes) took 80 s and made 388 requests with none failing. It reported 1 defect: the page needs about 13 s for its requests to settle because `GET /api/product/list` on the backend takes about 12 s every time. The 20 MB HAR downloaded and has no unredacted cookie headers.
- Fixed during the demo: a request whose response arrived but whose body was cut off by a redirect was recorded as status 0 (now keeps the real status); links that redirect to an already-checked page were re-scrolled (now skipped); the UI could miss the switch to "running" (the stream's first message now refreshes it).

**Not built or not verified yet:**
- The live runner stops at the cart; checkout, address and Cash on Delivery ordering are not automated in the web runner (the CLI journey still does it, opt-in).
- The journey uses common selectors (product links, size buttons, "Add to cart"); sites that name these differently are reported as "not found", not as defects. The Week 3 agent is meant to handle these.
- No logged-in live run against the real site yet (it needs your test account in the vault).

## Web workspace, Week 3 (2026-11-30)

**Verified (executed):**
- `orchestrator/test/app-agent.test.ts` with a scripted mock model (2 tests). On a shop whose names the fixed selectors do not know, it checks:
  - the agent plans read-only checks and a "buy" proposal is dropped;
  - it logs in and reaches the basket; "done" counts only when a fixed check agrees;
  - unsafe proposals are rejected (off-site goto, a made-up password, Place order);
  - test-account values appear in no prompt and nowhere in the stored run;
  - screenshots reach the model;
  - the user's expectation fails with the element highlighted;
  - a visible error message becomes a highlighted defect;
  - a URL the runner guessed (404) is not a defect;
  - a summary containing an outside link is replaced by the rules-based one;
  - with the model offline the run still finishes on the fixed rules.
- Whole suite: 45 pass, 1 skipped. `npm test` now has a 5-minute limit per test: one run of the agent tests hung while the real model was using this PC's CPU and GPU, and did not reproduce in 4 runs after.
- Real model (Ollama `qwen3.5:4b`, vision) on this PC (7.9 GB RAM, 4 GB GPU, model 42% on CPU, 4096-token context): about 6 s for a text call and 9 s with an image when warm; about 20 s per agent step with the full prompt and a half-size screenshot.
- Live site, signed out, real model:
  - the agent planned 3 checks;
  - the new visible-error check found that signed-out visitors see the raw database message "Operation `products.find()` buffering timed out after 10000ms" in a toast (highlighted on the screenshot);
  - the model's summary passed the guardrails and matched the facts;
  - the 8-minute agent budget ran out before any check got a verdict (the site needs about 13 s per page; that run still used the larger prompt).
- Problems found with the real model and fixed:
  - it left out the element number (index and value are now required, and a path or quoted label is accepted);
  - it put the verdict in the wrong field;
  - typed field values (the test e-mail) reached a prompt and the step log (scrubbed everywhere now; password fields are never read);
  - the agent read the page in the middle of a redirect;
  - "Login form not found" was filed before the agent had looked;
  - a task that reached its goal without the model saying "done" counted as failed (the fixed check decides now).

- Saved test data: any vault entry can be typed by the agent as `{{name}}` (unit-tested rules: names resolve to vault values, unknown names and passwords in text fields are refused, free text in password fields is refused); the settings page explains it. Not yet exercised by the real model on a form that needs it.
- Real model on a local shop with unfamiliar names, after the fixes: it found "Enter", filled both fields with placeholders (two unsafe proposals rejected) and logged in, confirmed by the fixed check; it then picked a product, size M and "Put in basket" before the 8-minute agent budget ran out (22-55 s per step on this PC). Nothing from the test account appeared in the stored run. Its summary had one factual slip (it said one check was completed when none were): the guardrails catch unsafe text, not wrong facts. The user's own expectation now runs right after login, before the journey, so it gets checked first.
- Some earlier "hung" test runs were caused by leftover test processes from a stopped run competing for the same test databases; they were removed.

**Not verified / limits:**
- A 4B model is slow and unreliable here. It needed the fixes above, wastes steps (it refills fields), and its verdicts must be reviewed; they are marked "AI verdict, review". A bigger model or GPU would help; the provider is configurable.
- Agent runs against the live site with a test account have not been done (it needs your account in the vault).
- The agent runner stops at the cart like the fixed runner; checkout stays out of scope.

## Web workspace, Week 4 (2026-11-30)

**Verified (executed):**
- `orchestrator/test/app-jira.test.ts` against a mock Jira REST v3 (5 tests):
  - settings are admin-only, need https (or a local URL with `QA_ALLOW_PRIVATE=1`), and the token is encrypted, never returned and not in the AI's test data;
  - Test connection works;
  - each defect gets one draft with numbered steps, expected and actual result and environment, and drafts are not duplicated;
  - members can edit drafts;
  - push creates the issue with an ADF description and attaches the PNG unchanged and a HAR trimmed to the minute around the defect;
  - two simultaneous clicks make one ticket;
  - an exported draft can't be edited or pushed again;
  - a Jira error (unknown project) is stored on the draft and it can be pushed again;
  - other workspaces can't see drafts or the export log.
- Demo in the browser:
  - Jira set up in Settings against the mock, and Test connection passed;
  - the earlier real run on foreverfrontend-sigma.vercel.app produced two drafts;
  - D1 (the on-page database-timeout message) was pushed from the workspace as QA-1;
  - the mock ticket shows the steps, expected and actual result (traced to `GET /api/product/list` returning HTTP 200 with `success:false` after 12.2 s), the annotated PNG (red banner and box around the toast) and a 3.6 MB HAR (the full run's HAR is 20 MB);
  - the Exported tickets page lists QA-1.

**Not verified:**
- No real Jira Cloud site has been used. The client follows the documented REST v3 calls, but field rules differ per project (for example a required component). A push without the priority field is retried once; other required fields would show as a Jira error on the draft.
- Drafts are written from the run's facts by fixed rules, not by the AI; only AI-verdict defects carry model text (their reason).

## Jira report format v2: QA Issue Report (2026-11-30)

**Verified (executed):**
- `app-jira.test.ts` (5 tests) checks the eight sections in order, the issue ID, the environment lines (browser version, scan time, build ID), the network evidence with the response body and initiator, console lines limited to the 30 s around the failure, server request IDs without cookies, the screenshot and trace lines, the rules-based root cause and fix, AI analysis refused when no model is set, and a push with 5 attachments (3 PNGs, HAR, console log) and ADF code blocks and headings.
- `evidence.test.ts` (3 tests) checks the request linked to an on-page error, request IDs, the database-timeout root cause, a null-data JavaScript error pointing at the bundle line, and that the panel views highlight the failing request and say how they were made.
- `app-run.test.ts` with a real browser checks that the Console and Network images are written for the 500, `console.log` holds the console error and no password, the trace is dropped when the test account was typed and kept (a valid zip) when not, and the browser version, build line and initiator are recorded.

**Not verified / limits:**
- The Console and Network images are drawn from captured data, not photographs of DevTools (a headless browser has none). They show the same facts.
- Jira descriptions list the images in section 6; they are attachments, not inline images (inline images need Jira media IDs that the REST attachment call does not return).
- "Related source file" is the bundled script and line the browser reports; the original source file needs the site's source maps, which are not read.
- Server logs are not read (no server access); the report gives the request IDs and time to find them.

## Login with sign-up fallback, readable ticket page (2026-11-30)

**Verified (executed):**
- `app-signup.test.ts` (4 tests, real browser, a local shop built like the Forever storefront):
  - an unregistered account goes login → "User doesn't exists" → sign up with the saved name, email and password → log in again → home page, with no defects and no account values in the stored run;
  - the same account later logs in directly without a second sign-up;
  - with sign-up not allowed, the failed login is reported with the site's message and a hint;
  - a wrong password never triggers a sign-up.
- Shown in the workspace with the saved `kana.*` account on that local shop: the four steps ran in about 12 s and the account was created; the live viewport, network inspector (`POST /api/user/login`, `/register`, `/login`) and step log followed along.
- The mock Jira ticket page was rebuilt and checked in the browser (report card, inline screenshots, console and HAR panels).

**Not verified:**
- Not run against foreverfrontend-sigma.vercel.app with the account: the run types a password into the live site, so it is started by the owner from the workspace. Its backend currently times out on database queries, so login and sign-up there are expected to fail with that error until the database is reachable.
- Sign-up forms with extra required fields (phone, terms checkbox, captcha) are not filled; such a sign-up is reported as failed with the site's message.

## PDF reports (2026-11-30)

**Verified (executed):**
- `app-jira.test.ts` checks a per-defect PDF (valid `%PDF`, file name from the issue ID, the draft records it), a whole-run PDF (bigger, with a cover page), PDFs kept in the run folder, the eight section titles and the request found in the PDF text (via PyMuPDF when installed), and 404 for another workspace.
- Sample from the real run on foreverfrontend-sigma.vercel.app: 9 pages, 958 KB, made in about 3 s. Pages were rendered to images and checked: cover with counts and the issue list, then each report with sections 1-8, full-width screenshots (failure, Console, Network), the console log and the HAR table.

**Limits:**
- Printing is done by headless Chromium on the server; external links in the PDF point to the live site and to this app (the trace link needs a signed-in user).

## Known gaps / honest limitations

- Embeddings are a lexical feature-hashing stand-in, not a semantic model.
- Static scan is regex-based (all hits *Potential*); no dependency/CVE scanning.
- Accessibility is a DOM smoke check; layout is overflow-only; no visual-regression baselines.
- Browser checks cover only configured routes/workflows (no crawling, no auth flows).
- Score weights/penalties are a documented heuristic (`orchestrator/src/score.ts`); the demo "FIXED" mode simulates a fix via env flag, not a real commit.
- Revision is the git SHA when the repo is a checkout; otherwise a `workspace-<hash>` content hash (not a commit SHA).
- Defer-list items (Kubernetes, other languages, agent swarms, fine-tuning) intentionally absent.

## Milestone view

| # | Milestone | State |
|---|---|---|
| 1 | Foundation (repo, schemas, seeded demo, Docker runner, Actions) | Repo/schemas/demo/Docker runner verified; Actions unexecuted |
| 2 | QA engine | Verified (local mode) |
| 3 | Security + queue | Verified: passive baseline, ZAP baseline, scope enforcement, Redis queue + API |
| 4 | AI + memory | Fingerprints/lifecycle/retrieval/validation verified on file store and Postgres; LLM tool calling unexecuted |
| 5 | Report | Verified (HTML/PDF, score, coverage, confidence, run comparison) |
