# Retention policy (proposal)

Not implemented yet. Applies once approved; until a defect registry exists, "unresolved" means the latest run of each site and every run with tickets exported to Jira (on 9 Dec 2026: `ts_UB0cHqVoi9Fo`, `ts_sAecNLvS-3EH`, `ts_gHla2TVrmIho`, `ts_TfYBhRqbNIwq`, `ts_HrDvxp00pbWy`).

| What | Kept | Why |
|---|---|---|
| Source code, migrations, playbooks, tests, docs | Forever (git) | Application |
| Database: sessions, drafts, Jira exports, knowledge, page memory, history | Forever | Defect intelligence and history |
| Defect history (future registry) and evidence of OPEN / REOPENED / INTERMITTENT defects | Until the defect is RESOLVED, FALSE_POSITIVE or WONT_FIX, then 90 days | Proof for an open issue |
| Run JSON (`defects.json`, `summary.json`, `network.json`, `explore/*.json`, …) | Forever (small: about 4 MB a run) | Dashboard, history and comparison need them |
| Screenshots | Forever while the run is in history (about 2–15 MB a run) | Evidence shown in reports |
| Regression specs | Forever | Re-run to prove a fix |
| `trace.zip` (Playwright trace) | Latest run per site + runs with open or exported defects; others **14 days** | Debugging only; 300–770 MB a run |
| `network.har` (full recording) | Same as traces | `network.json` keeps the readable network log; the HAR is only needed to attach to a ticket |
| Generated PDFs (`reports/*.pdf`) | Latest per run; rewritten on every download | Regenerable from the run's JSON and screenshots |
| `apps/web/.next`, `test-results/`, `.qa/regression-check-*`, `runs-disc/`, `runs/` | Delete at will | Regenerable |
| Old archives (`*.tar.gz`) | Delete after a look | Not referenced |

## Settings to add (proposal)

| Setting | Default | Meaning |
|---|---|---|
| `QA_WEB_RUNS_DIR` | `C:\QA-Data\runs-web` | Run output outside OneDrive |
| `QA_WEB_UPLOADS_DIR` | `C:\QA-Data\uploads-web` | Chat uploads outside OneDrive |
| `QA_RETAIN_TRACE_DAYS` | 14 | Age after which a superseded run's trace and HAR are removed |
| `QA_TRACE` | `on-failure` | Record a full trace only when a run has confirmed defects (today: every run) |

A daily job in the worker would apply the trace/HAR rule, logging every file it removes, and never touch a protected run.
