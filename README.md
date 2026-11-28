# QA Orchestrator

An agentic QA tool for **authorized** websites and repositories. It detects the stack, builds a **bounded test plan from an approved tool catalog**, runs browser, API, static and passive-security checks (in disposable Docker containers when available), captures real evidence (screenshots, network calls, console output, recordings), remembers past defects, scores the result, and writes a self-contained HTML/PDF report.

> **Status:** a working first vertical slice. [docs/STATUS.md](docs/STATUS.md) lists exactly what has been executed and verified, and what has not. Nothing in this repo claims a feature works unless it was run.

## What it does

- **Scope first.** A run needs an authorization attestation and an explicit host allow-list. Out-of-scope and private/internal hosts are blocked (including browser sub-requests). Only safe API methods (GET/HEAD/OPTIONS) are executed.
- **Stack detection** from manifests (Node/TypeScript/Express/React/Next/Vue/NestJS/Fastify, Python). Unsupported stacks (Go, Rust, Java, Ruby, PHP) are reported as *not tested*, never silently skipped.
- **Bounded plan.** Tools come from a fixed catalog with typed arguments, timeouts and allow-listed scripts. An optional LLM may only *choose and order* catalog tools; it can never add a tool or run a command.
- **Runners:** Playwright (one window, one tab; desktop/tablet/mobile fit, console, network with status codes, accessibility smoke, page speed, form and login flows), API expected-vs-actual checks with latency, static pattern scan with file and line, passive security baseline (+ optional OWASP ZAP baseline), allow-listed project scripts.
- **Evidence.** Screenshots (taken at the moment of failure), Network and Console panel captures, traces, a session recording, raw tool output. Findings link to real files; the LLM can not invent evidence.
- **Test cases before testing.** Cases live in `testcases.json`; the report shows each as Passed / Failed / Inconclusive / Not run. "Not run" is never counted as a pass.
- **Defect memory.** Stable fingerprints plus similarity search (PostgreSQL + pgvector, or a local file store). A defect is *resolved* only when a later run executes the same check and it passes.
- **Quality score** (0-100) with category sub-scores, coverage and confidence; categories with no coverage are *Not assessed*. It is a quality signal, not a security certification.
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
| `ai/agent.py` | Optional LLM tool-calling agent (plan selection and evidence-bound summary) |
| `db/schema.sql` | PostgreSQL + pgvector schema |
| `docker/`, `docker-compose.yml` | Non-root runner image; Postgres (pgvector) and Redis |
| `.github/workflows/qa.yml` | PR/commit workflow: typecheck, tests, QA run at the exact SHA, evidence assertions, artifact upload |
| `demo-app/` | Seeded-bug demo target |
| `targets/` | Example target: configs, written test cases, test-data template |
| `orchestrator/test/` | Unit tests (scope, fingerprints, lifecycle, score, guardrails, queue, test data) |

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

## API

```powershell
$env:QA_API_KEY = "<16+ characters>"; $env:QA_WORKSPACES = "$PWD\workspaces"
npm run serve -- --port 8080
```

`POST /runs` (Bearer key; body: `project, config, repo, scope{allowedHosts, authorizedBy}`) returns `202 {job_id}`; `GET /runs/:job`; `GET /projects/:p/defects`; `GET /artifacts/:run/...`. Docker isolation is required unless `QA_ALLOW_LOCAL_ISOLATION=1`; private-host scope needs `QA_ALLOW_PRIVATE=1` on the server.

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
