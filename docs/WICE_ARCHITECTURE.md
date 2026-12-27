# WICE architecture and data flow

The Website Intelligence & Coverage Engine runs inside the explore engine (`packages/runner/src/explore/`). It is turned on by the survey walk-through (`survey: true`, the CLI's `--survey` or `--plan`, and every run started from the web app).

**Principle:** code finds and checks; the model never decides that something is a bug.

## Data flow

```
start URL ─► sign-in (sign-up / login / saved session)
          │
          ▼
  Discovery (survey.ts)
    robots.txt + sitemap.xml ─┐
    links on each page  ──────┼─► page queue (normUrl :id templates)
    site profile + test plan ─┘
          │
          ▼
  Manager (manager.ts) ── priority queue, N lanes, each its own browser context
    │                     (signed-in storageState, same scope blocking)
    ├─ inspect task ──► page fingerprint ─► unchanged? reuse stored inventory
    │                                      changed/new? full inspection:
    │                                        elements, components, edges,
    │                                        axe-core (a11y.ts)
    │      └─► submits test tasks for this page (pipelined)
    ├─ light task  ──► pages 3+ of a template: open, status, title only
    ├─ test task   ──► caseRunner.runOne: oracle per case (plan.ts)
    │                  decision EXECUTE / SKIP / REINSPECT / BLOCK / ESCALATE
    ├─ goal task   ──► Browser Use lane (lane.ts ─► ai/browser_use_lane.py)
    └─ deadline    ──► anything not started is DEFERRED, never passed
          │
          ▼
  Findings ─► Verification (verify.ts), fresh browser context per finding
                confirmed      = reproduced and objective oracle
                suspected      = subjective oracle (layout, AI, Browser Use)
                not_reproduced = did not happen again (flaky)
                unverified     = cannot be re-run, or time ran out
          │
          ▼
  Regression (regress.ts) ─► one Playwright spec per confirmed bug,
                             kept only if it fails for its own QA-BUG tag
          │
          ▼
  Report (report.ts) ─► coverage ledger, readable test plan, site map,
                        confirmed bugs vs other findings, PDF / HTML
  Page memory (knowledge.ts, app_kn_pages) ─► next run's reuse
```

## Modules

| Part | File | What it does |
|---|---|---|
| Discovery, walk-through | `survey.ts` | sitemap, page IDs, templates, components, edges, case generation, `walkthrough()` |
| Manager | `manager.ts` | priority queue, lanes, dedupe by task id, deadline and deferral, live stats |
| Planning | `plan.ts` | oracle per case type, risk priority, decisions, plan intake (CSV/JSON/YAML/MD/TXT), readable plan |
| Accessibility | `a11y.ts` | axe-core injected with `page.evaluate` (not blocked by the site's CSP) |
| Verification | `verify.ts` | re-runs case, a11y rule, link, sign-in gate or action in a fresh context |
| Regression | `regress.ts` | writes and validates `bug-*.spec.ts` |
| Browser Use lane | `lane.ts`, `ai/browser_use_lane.py` | goal cases; guardrails in the lane; verdicts are subjective |
| Run loop | `crawl.ts` | wires the above into the explore run, then journey, verification, logout |
| Ledger, report | `report.ts` | coverage ledger and report sections |
| Page memory | `packages/data/src/knowledge.ts`, migration `0009_kn_pages.sql` | fingerprint and results per page |
| Live events | `packages/core/src/events.ts`, `packages/runner/src/live-run.ts` | `wice` and `agents` events over SSE |
| Dashboard | `apps/web/components/wice-pane.tsx`, `panes.tsx` | Coverage and Agents tabs |

## Storage

- `app_kn_pages (workspace_id, domain, path)`: page ID, fingerprint, inventory and results, run ID, time.
- Run outputs under the run folder: `explore/report.{json,md}`, `site-map.{md,json}`, `test-plan.md`, `test-cases.{md,json}`, `plan-blocked.json`, `regression/bug-*.spec.ts`. The API serves them at `/sessions/:id/explore/:name` and `/sessions/:id/regression/:name`.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `QA_WORKERS` / `--workers` | 4 | lanes (browser contexts) in the manager |
| `QA_SURVEY_MAX_PAGES` / `--max-pages` | 40 | pages the walk-through inspects |
| `--plan <file>`, `playbooks/sites/<host>.plan.*` or `targets-private/sites/<host>.plan.*` | none | test plan to follow first |
| `QA_BROWSER_USE` | on when installed | `0` turns the Browser Use lane off |
| `QA_BROWSER_USE_PYTHON` | `ai/.venv` | the lane's Python |
| `QA_LLM_BASE_URL`, `QA_LLM_MODEL`, `QA_LLM_REASONING_EFFORT` | from `.env` | the model, for classification and the lane |
