# Retention policy

**Built:** the `trace.zip` and `network.har` rules (`packages/data/src/retention.ts`). The worker applies them when `QA_RETAIN_TRACE_DAYS` is set and removes nothing when it is not. `npm run clean:recordings` lists what would go; add `-- --apply` to remove it. Never removed: the newest finished run of each site, runs that show an open defect, runs with an exported ticket, and runs still going. The other rows describe what is kept, or can be deleted by hand.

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

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `QA_WEB_RUNS_DIR` | `runs-web` (outside OneDrive is better, e.g. `C:\QA-Data\runs-web`) | Run output outside OneDrive |
| `QA_WEB_UPLOADS_DIR` | `uploads-web` | Chat uploads outside OneDrive |
| `QA_RETAIN_TRACE_DAYS` | not set (off) | Age after which a superseded run's trace and HAR are removed |
| `QA_TRACE` | `on-failure` | Keep the full trace only when a run failed or found a confirmed defect; `always` keeps every one, `off` records none |

The worker checks every `QA_JANITOR_MIN` minutes and logs every file it removes.
