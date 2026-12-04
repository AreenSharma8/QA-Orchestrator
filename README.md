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
| `apps/web/` | Next.js workspace UI: 3-pane workspace, run history, settings and vault |
| `apps/api/` | Web-app API (accounts, roles, workspaces, OIDC single sign-on, vault, intake, chat, Jira, PDFs) and the machine API |
| `apps/worker/` | Run worker: takes queued runs and executes them |
| `apps/cli/` | Command line: `run`, `discover`, `catalog`, `serve`, `worker`, `mock-jira`; helper scripts |
| `packages/core/` | Domain model: types, scope guard, guardrails, score, fingerprints, catalogs, redaction, crypto helpers, defect titles |
| `packages/data/` | PostgreSQL access and SQL schema (`sql/`), Redis queue and live event bus |
| `packages/ai/` | Model provider settings and client |
| `packages/runner/` | Browser runs, AI agent loop, UI review, security scan, Playwright/API/static/security/script runners, discovery |
| `packages/pipeline/` | Repository QA pipeline: plan, execute, score, report, history |
| `ai/agent.py` | Optional LLM tool-calling agent (plan selection and evidence-bound summary) |
| `docker/`, `docker-compose.yml` | Non-root runner image; Postgres (pgvector) and Redis |
| `.github/workflows/qa.yml` | PR/commit workflow: typecheck, tests, QA run at the exact SHA, evidence assertions, artifact upload |
| `demo-app/` | Seeded-bug demo target |
| `targets/` | Example target: configs, written test cases, test-data template |
| `tests/` | All tests: unit, integration (API, database, queue) and end-to-end runs, with fixtures and mock services |
| `docs/` | `TECH_STACK.md` (stack), `ROADMAP.md` (re-architecture plan), `STATUS.md` |
