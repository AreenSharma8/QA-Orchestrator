# QA Orchestrator: architecture diagram

How a test run flows through the system, top to bottom. Solid arrows are the run's path; dotted arrows are reads and writes to storage, the live stream back to the browser, and calls to outside services. An arrow from a group stands for every part of it. The safety group has no arrows because it applies to every request the test engine and the grid make. File names are relative to `apps/` and `packages/`. The design of the walk-through engine is in [WICE_ARCHITECTURE.md](WICE_ARCHITECTURE.md).

A rendered copy: [architecture-diagram.png](architecture-diagram.png).

```mermaid
flowchart TB
  tester(["Tester"])

  subgraph entry["1 · Entry points"]
    cli["Command line · cli/src/cli.ts<br/>explore: runs the test engine (5) directly<br/>run · pr: the repository pipeline"]
    web["Web app · Next.js<br/>web/app: workspace, history,<br/>knowledge, settings"]
  end

  subgraph api["2 · API · Fastify (api/src)"]
    routes["Routes<br/>routes.ts · server.ts"]
    intake["Intake and chat<br/>intake.ts · assist.ts"]
    auth["Accounts and sign-in<br/>auth.ts · oidc.ts (SSO)"]
    vault["Vault (encrypted test accounts)<br/>data/vault.ts"]
    allow["Allow-list<br/>data/allowlist.ts"]
  end

  subgraph queue["3 · Queue"]
    redis[("Redis · BullMQ<br/>data/queue.ts · runs.ts")]
    sched["Scheduler (monitoring runs)<br/>data/schedules.ts"]
  end

  subgraph worker["4 · Worker (worker/src/jobs.ts)"]
    jobs["Takes a queued run<br/>keeps time for the grid"]
    live["Live run<br/>runner/live-run.ts"]
    bus["Live stream · SSE<br/>data/bus.ts · live.ts<br/>steps, network, coverage, agents, defects"]
  end

  subgraph engine["5 · Test engine (runner/src)"]
    agent["AI agent<br/>agent.ts · resilient.ts"]
    explore["Explore engine<br/>explore/crawl.ts<br/>sign-in · every control once · state graph"]
    subgraph wice["Walk-through (WICE)"]
      survey["Site map and test cases<br/>explore/survey.ts · plan.ts"]
      manager["Manager · parallel lanes<br/>explore/manager.ts"]
      checks["Checks: playbooks, journey,<br/>axe-core accessibility<br/>playbook.ts · journey.ts · a11y.ts"]
      lane["Browser Use lane<br/>explore/lane.ts"]
    end
    label["Control labels<br/>explore/classify.ts · learn.ts"]
    verify["Verification in a fresh browser<br/>explore/verify.ts"]
    regress["Regression test per confirmed bug<br/>explore/regress.ts"]
    review["UI review · security checks<br/>uireview.ts · websec.ts"]
    shots["Annotated screenshots<br/>annotate.ts"]
  end

  subgraph grid["6 · Cross-browser grid"]
    gridrun["Chromium · Firefox · WebKit<br/>desktop and phone<br/>runner/grid-run.ts"]
    sandbox["Sandboxes<br/>runner/isolation: docker.ts · egress-proxy.ts"]
  end

  subgraph safety["Safety on every request (applies to all of 5 and 6)"]
    guard["Scope and production guard<br/>core/scope.ts · egress.ts · guardrails.ts · policy.ts"]
    redact["Secret redaction<br/>core/redaction.ts"]
  end

  subgraph data["7 · Data, AI and reports"]
    ai["AI client and quota<br/>ai/client.ts · quota.ts"]
    pg[("Postgres<br/>data/db.ts · runstore.ts<br/>knowledge.ts: labels, page memory")]
    s3[("Evidence store · S3<br/>data/evidence.ts")]
    files[("Run folder<br/>report, site map, test plan,<br/>regression specs, HAR, trace")]
    reports["PDF and HTML reports<br/>reports/pdf.ts · report-html.ts"]
    jira["Jira drafts and export<br/>reports/jira.ts"]
  end

  subgraph ext["Outside services"]
    site(["Target website"])
    llm(["AI provider<br/>OpenCode Go · DeepSeek"])
    bu(["Browser Use · Python<br/>ai/browser_use_lane.py"])
    jiraext(["Jira"])
  end

  subgraph pipe["Repository pipeline (separate path)"]
    pipeline["pipeline/pipeline.ts<br/>plan.ts · report.ts · summarize.ts"]
  end

  tester --> cli
  tester --> web
  web --> routes
  routes --> intake
  routes --> auth
  intake --> vault
  intake --> allow
  intake --> redis
  sched --> redis
  redis --> jobs
  jobs --> live
  live --> agent
  live --> explore
  live --> review
  explore --> survey
  survey --> manager
  manager --> checks
  manager --> lane
  explore --> label
  checks --> verify
  explore --> verify
  verify --> regress
  live --> gridrun
  gridrun --> sandbox
  live -- "opens its browser in" --> sandbox
  cli --> pipeline

  engine -.-> site
  sandbox -. "opens the visited pages" .-> site
  lane -.-> bu
  bu -.-> site
  engine -.-> ai
  ai -.-> llm
  bu -.-> llm
  engine -.-> files
  checks -.-> shots
  sandbox ~~~ guard
  live -. "results, knowledge" .-> pg
  live -.-> s3
  live -.-> reports
  reports -.-> files
  jira -.-> jiraext
  live -. "live events" .-> bus
  bus -.-> web
  routes -.-> reports
  routes -.-> jira
```

## Reading it

1. The tester starts a run in the web app (or the command line). The API checks the site is on the allow-list, stores any test account in the vault, and queues the run in Redis.
2. The worker takes the run and starts the live run. It keeps 5 minutes (`QA_GRID_RESERVE_S`) for the cross-browser grid at the end.
3. The live run opens its browser in a sandbox of its own (`QA_RUN_SANDBOX`), then drives the AI agent (planned checks), the UI review and security checks, and the explore engine.
4. The explore engine signs in, then the walk-through maps the site and tests it in parallel lanes; pages unchanged since the last run are reused. Open-ended plan items go to the Browser Use lane.
5. Every finding is tried again in a fresh browser; when the two results disagree, a third try decides (2 of 3). Only confirmed findings are bugs, and each gets a Playwright regression test.
6. Everything streams live to the web app; at the end the reports, PDF and evidence are saved, and what was learned goes to Postgres for the next run.
7. The grid opens the visited pages in each browser and screen size, each in its own sandbox.

The safety guard and secret redaction apply throughout: no production or off-site requests, no live payments, no secrets in logs, prompts or reports.
