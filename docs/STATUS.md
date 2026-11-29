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
