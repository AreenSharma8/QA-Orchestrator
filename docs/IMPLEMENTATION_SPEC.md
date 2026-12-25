# Implementation specification: production-grade QA Orchestrator

This turns the *Production-Level Testing Architecture & Improvement Plan* into work on the actual repository: which files
stay, which change, which are replaced, what is new, the interfaces, the database changes and the acceptance tests.
It is grounded in the code at commit `4a91a0f` plus the fixes listed in section 1.

Rules that apply to every item below (already in force, kept):
- The user owns the authorization decision; active, destructive or load testing needs explicit permission and a safe environment.
- Website content is untrusted input; the AI never decides a verdict and never gets unrestricted actions.
- A check that did not run never passes and never resolves a defect.
- Tests run on `qa_test*` databases only.

**Second input (adopted):** *QA_TESTING_RULES_UPDATED_IMPLEMENTATION_BLUEPRINT.pdf* (26 pages, version 1.0). Where it is
more specific than this spec, it wins:

- **Terminal test states:** exactly one per planned test: PASSED, FAILED, SKIPPED, BLOCKED, TIMED_OUT, INCONCLUSIVE, FLAKY.
- **Module verdicts** add PARTIAL (`terminal < planned`). Order of evaluation: NOT_SELECTED → REQUIRES_ACCESS → NOT_TESTED → PARTIAL → FAILED → WARNING → PASSED.
- **Coverage:** an empty denominator is 0 % / NOT APPLICABLE, never 100 %. Page visits are discovery coverage, not test coverage.
- **Safety policy** (`packages/core/src/policy.ts`): approval records with an expiry for load tests (`LoadApproval`), fault injection (`FaultScenario`, 60 s cap, test/staging only), destructive data checks (`DataCheck`, never on production), and active security scans (`SecurityScope`, scope allowlist). Plus `redactSensitive()` before anything is persisted or exported.
- **Module catalogue:** 18 ids. The current 12, plus `latency`, `uiux`, `businessWorkflow` (P0), `inputSecurity`, `thirdParty` (P1), and `device`, `fileIO`, `realtime` (P2).
- **File ownership** (blueprint appendix A): `core/result-schema.ts`, `core/coverage.ts`, `core/defect-identity.ts`, `core/lifecycle.ts`, `core/policy.ts`; runners grouped by area.
- **Three layers kept apart:** raw observations, normalized findings, user-facing defects. Rule packs and runners are versioned.
- **Caveats adopted:** fingerprint changes need an alias migration; new tests ship behind feature flags.

**Deviations, with reasons:**
- axe `best-practice` rules are not WCAG: they stay a separate informational tier, not part of the WCAG profile.
- A missing canonical is an *indexability classification*, not a defect (Google treats canonicals as optional).
- New module ids are added to the catalogue, but the intake shows them inside the 12 existing cards until each one has a runner. A module without a runner always reports NOT TESTED.

---

## 1. The plan's claims, checked against the code

| Plan claim | Verified in code | Action |
|---|---|---|
| Touch targets: text says 44×44 px, code flags < 32 px and only when more than 3 | **True** (`uireview.ts`, the old line 57 and 94) | **Fixed now.** WCAG 2.2 SC 2.5.8 (AA): 24×24 px with the spacing and inline-link exceptions, no "more than 3" threshold; 44×44 px is a separate recommendation (never an issue). Test: `tests/uireview.test.ts`. |
| Mobile overflow does not name the element | **True** | **Fixed now.** The elements reaching past the screen edge are listed. |
| Grid uses a default of 4 routes and truncates silently | **True** (`grid-run.ts:50`, `grid-settings.ts:13` default 4, max 10) | **Fixed now** (disclosure): `grid.json` and `GridResult` carry `pagesSkipped` / `pagesTotal`; the run step and the Cross-browser module result name the pages not checked. Profile-based route coverage is P1 (section 4). |
| Local-process fallback not disclosed | **Partly true.** The final step names the real isolation, but the first step said "each in its own sandbox" before it was known | **Fixed now.** The first step no longer claims a sandbox. |
| Latency relies on `networkidle` and a 10 s threshold | **True** (`live-run.ts:104`, `:283`) | P0 (section 3.6). |
| Fingerprints from normalized text and routes, SHA-1 | **Partly true.** Most categories already key on structured fields (method + path template + status, axe rule id, SEO rule id, check id + element); text is used for console messages and older titles. SHA-1 is used as an identifier, not for security | P0 (section 3.3): a structured identity v2 with SHA-256, keeping BUG numbers. |
| A defect is resolved when a broad category was covered | **Partly true.** Resolution is per category and place (`coveredBy`: same request, same axe pages, same SEO pages, same test case name), not per assertion | P0 (section 3.4): resolution requires the same rule and assertion to re-execute and pass. |
| Every third-party failure is informational | **True** (`triage.ts`, `THIRD` includes payment gateways) | P1 (section 4.9): payment and auth providers failing during checkout or sign-in become counted defects; background noise stays informational. Needs real-run evidence before changing (earlier Razorpay test-mode runs produced noise). |
| UI review measurements may not run | **Found while fixing:** `page.evaluate` with named functions fails under tsx unless the caller installed `NAME_SHIM`; the live run does, a bare page does not | **Fixed now:** `reviewPage` installs the shim itself. |

---

## 2. Keep / improve / replace / add, by file

| Area | File(s) | Decision |
|---|---|---|
| Browser automation, parallel lanes, resilient helpers | `packages/runner/src/live-run.ts`, `explore/crawl.ts`, `explore/manager.ts`, `explore/survey.ts` | **Keep** |
| Lighthouse (median of 3) | `explore/perf.ts` | **Keep + expand** (P1) |
| axe-core | `explore/a11y.ts` | **Keep + expand** (P1) |
| OWASP ZAP passive, header and traffic checks | `websec.ts` | **Keep** as the passive layer; add layers (P1/P2) |
| SEO rules | `core/seo-rules.ts`, `runner/seo.ts` | **Keep + expand** (P1) |
| Cross-browser grid | `grid-run.ts`, `runners/visual.ts` | **Keep + improve** route coverage (P1) |
| Functional case execution (judgment by URL, message or "page opens") | `explore/survey.ts:600-700`, `explore/crawl.ts:486-506` | **Replace the verdict** with assertions (P0) |
| Latency verdict (`networkidle` + 10 s) | `live-run.ts:274-300` | **Replace** (P0) |
| Defect identity | `core/triage.ts` (`out()`, keys per branch) | **Replace** with identity v2 (P0) |
| Lifecycle and resolution | `core/triage.ts` `nextStatus`, `coveredBy`; `data/registry.ts` | **Replace** with assertion-based resolution (P0) |
| Coverage | `data/registry.ts` `coverageOf`, `moduleResults` | **Replace** with evidence-backed coverage (P0) |
| Reports, dashboard, consistency | `reports/customer-*.ts`, `data/consistency.ts`, `apps/web` | **Keep** the single snapshot; **extend** to tests and assertions (P0) |
| AI planning, labels, suggestions | `agent.ts`, `explore/classify.ts`, `uireview.ts` (ideas) | **Keep, restricted:** never a verdict (already); add a policy validator for AI-planned tests (P0) |
| API contract testing | none | **Add** (P0) |
| Visual baselines | none (layout checks only) | **Add** (P1) |
| Database adapters, load (k6), fault injection, telemetry, WebSocket, files, third-party integration | none | **Add** (P1/P2), each behind explicit authorization |

---

## 3. P0: foundation (do first, in this order)

### 3.1 One execution contract for every runner

New `packages/core/src/execution.ts`:

```ts
export type TestStatus = "PASSED" | "FAILED" | "SKIPPED" | "BLOCKED" | "TIMED_OUT" | "FLAKY" | "INCONCLUSIVE" | "NOT_EXECUTED";
export type AssertionStatus = "PASSED" | "FAILED" | "NOT_EVALUATED" | "ERROR";
export interface AssertionResult { id: string; name: string; expected?: unknown; actual?: unknown; status: AssertionStatus; message?: string }
export interface Evidence { screenshot?: string; trace?: string; har?: string; network?: number[]; console?: string[]; dom?: string; limitation?: string }
export interface TestRecord {
  runId: string; testId: string;            // stable: module + rule + route template + target (sha-256, see 3.3)
  module: ModuleId; ruleId: string; ruleVersion: string;
  route?: string; target?: string;           // element or endpoint identity
  environment: { browser: string; viewport: string; profile: string; isolation: string };
  status: TestStatus; reason?: string;       // every non-PASSED status has a reason (no silent skips)
  assertions: AssertionResult[]; evidence: Evidence;
  startedAt: string; durationMs: number; attempt: number; source: "rule" | "plan" | "ai-plan";
}
```

- **Producers (adapters, no behaviour change at first):** `survey.ts` `caseRunner.record`, `crawl.ts` `evaluate`, `lane-http.ts`, `seo.ts`, `websec.ts`, `perf.ts`, `a11y.ts`, `grid-run.ts`, `journey.ts`. Each emits `TestRecord`s through one `recordTest()` in `live-run.ts` and writes `tests.jsonl` in the run folder.
- **Database:** migration `0012_test_results.sql`: `app_test_results` (run, test id, module, rule, status, reason, environment, timings, evidence json) and `app_assertions` (test id, assertion id, status, expected, actual).
- **Acceptance:** every planned test has a terminal status (`tests.jsonl` count = planned count); `SKIPPED`/`BLOCKED`/`NOT_EXECUTED` always have a reason; a fixture run with a forced timeout produces `TIMED_OUT`, not a missing row.

### 3.2 Functional assertion engine (replace the verdicts)

New `packages/runner/src/explore/assertions.ts`, used by `survey.ts` case execution and `crawl.ts` checks:

| Case | Today's verdict | Assertions |
|---|---|---|
| `form_validation` | the URL did not change / a message appeared | each required field reports invalid (`:invalid`, `aria-invalid`, an associated error element via `aria-describedby`/`aria-errormessage`); no submit request, or the server answered 4xx; no success state |
| `email_validation` | as above | the field is invalid for `not-an-email`; a valid value clears it (positive control) |
| `link_works` / `card_opens` | the page opens | destination status < 400; not a soft 404 (title/heading/body "not found"); destination has expected content (heading or the link text) |
| `profile_saves` | values present after reload (kept) | exact value per field after a fresh reload, and the API response that saved it (status + echoed value) |
| cart (playbook) | count goes up | line item present with name and quantity; total = sum of lines; quantity +/− updates total; persists after reload |
| login / logout | page change | session cookie or token present / cleared; a protected page answers accordingly |

- **Test generation:** `CaseFactory.forPage` gains negative, boundary (min/max length from `maxlength`/`minlength`/`pattern`), and duplicate-submit cases; each case declares its assertions.
- **Safety:** an action classifier (already in `classify.ts`) blocks destructive intents (delete, pay, send) unless the plan allows them; blocked cases are `BLOCKED` with the reason.
- **Acceptance:** on `tests/fixtures/wice-site.ts`, a form that only changes the URL but shows no field error fails the assertion; a working form passes; no case passes on URL change alone.

**Implemented (assertion engine, first part):** `runner/src/explore/assertions.ts`.
- **Links and cards** must pass `status_ok`, `not_soft_404` (heading, title, or a short page's text) and `has_content`.
- **Empty or invalid-email forms** must pass `*_refused` (a field flagged by the browser or ARIA, an error tied to the field or shown after the submit, a disabled submit, or a 4xx answer), `nothing_saved` (no write request answered 2xx) and `no_success_message`.
- **Email fields:** a valid address must then be accepted (`valid_email_accepted`).
- **Recording:** a submit button that cannot be clicked is SKIPPED. Text already on the page before the submit doesn't count. Assertions are stored on each result and carried into `results.json`.
- **Still open:** cart, login and logout assertions; boundary, negative and duplicate-submit case generation; blocking destructive cases through the classifier.

### 3.3 Defect identity v2

In `core/triage.ts`, `out()` builds `identity = { project, category, ruleId, assertionId, routeTemplate, component, endpoint }` and `fingerprint = sha256(canonical JSON)`.
- Environment (browser, viewport) stays occurrence metadata, as today.
- **Migration `0013_identity_v2.sql`:** adds `identity jsonb`, `fingerprint_v2`; a one-time job maps every registry row to v2; rows that map to the same v2 identity are merged under the lowest BUG number, and the merge is logged in the defect history (3.4).
- **Acceptance:** the 5+1 consistency benchmark gives identical BUG ids across five runs; two different assertions on the same page and rule are different defects; a reworded console message on the same rule and assertion is the same defect.

**Implemented (identity v2):** `core/defect-identity.ts` (structured identity, canonical JSON, `v2-` + 32 hex of SHA-256), `TRIAGE_VERSION` triage-7.
- **Same fields as v1.** v2 keeps exactly the identity fields of triage-6, so no defect merges or splits on upgrade. Checked read-only on the dev database: 113 of 113 comparable sightings map to their existing BUG rows.
- **Migration `0012_identity_v2.sql`** (0012, not 0013) adds `fingerprint_v2`, `identity` and `app_defect_events`. Existing rows keep their key and BUG number. They are matched by v2 first, then by the v1 fingerprint of the same identity, and record v2 on the next sighting.
- **Backfill.** `scripts/identity-backfill.ts` records v2 on old rows from the run folders (dry run by default; `--apply` writes). On the dev database, 78 of 80 rows can be upgraded.
- **Not done here:** merging rows whose v2 identities coincide. None can coincide while v2 keeps the v1 fields; merging becomes relevant when assertion ids join the identity (3.2).

### 3.4 Lifecycle v2 and resolution by assertion

| v2 state | From today's state |
|---|---|
| NEW | first sighting (today: NEEDS_VERIFICATION) |
| TRIAGED | severity, category and confidence assigned (same moment as NEW today) |
| CONFIRMED | reproduced by independent re-check (today: OPEN with confirmed confidence) |
| OPEN / IN_PROGRESS | waiting for a fix (IN_PROGRESS set by a person or Jira status) |
| FIX_VERIFIED | the original assertion passed once on the fix |
| RESOLVED | FIX_VERIFIED + dependent regression tests pass, with fresh evidence |
| INTERMITTENT, NOT_REPRODUCED, FALSE_POSITIVE, REOPENED | as today |
| BLOCKED, DEFERRED | new (BLOCKED: the check cannot run; DEFERRED: a person's decision) |

- **Resolution rule (replaces `coveredBy`):** a defect moves to FIX_VERIFIED only if the same `testId` and `assertionId` executed in a comparable environment (same browser engine and viewport class) and the assertion is `PASSED` with evidence. A run that did not execute it leaves the state unchanged.
- **History:** new table `app_defect_events` (defect, from, to, reason, run, evidence, at), written on every change; the Defects page shows the timeline.
- **Acceptance:** fixture tests for every transition; a run without the module cannot change any state (already tested; kept).

**Implemented (lifecycle, first part):** the rules moved unchanged to `core/lifecycle.ts`, plus `eventsFor`. The registry writes `app_defect_events` (created, status, identity_upgraded, manual), once per run per kind. `GET /registry/:project/:bug/events` returns the history. **Still open:** the new states (TRIAGED, CONFIRMED, FIX_VERIFIED, BLOCKED, DEFERRED), resolution by `testId` and `assertionId` (needs 3.2), and the Defects page timeline.

### 3.5 Evidence-backed coverage and module verdicts

`data/registry.ts` `moduleResults` is computed from `TestRecord`s:
- Route coverage = inspected eligible routes / discovered eligible routes.
- Test coverage = executed / planned.
- Assertion coverage = evaluated / planned assertions.
- Element coverage = acted eligible controls / discovered eligible controls.
- API coverage = tested operations / known operations (from the OpenAPI file when given).
- Counts of passed, failed, skipped, blocked, timed-out, flaky and inconclusive tests.

A module is PASSED only if all of its mandatory tests executed and passed and no unresolved CRITICAL/HIGH remains; otherwise FAILED, WARNING or NOT TESTED (with the reason).

### 3.6 Latency engine (replace the verdict)

New `packages/runner/src/latency.ts`:
- **Measurements:** from Navigation Timing (`domainLookup*`, `connect*`, `secureConnectionStart`, `responseStart`, `domContentLoadedEventEnd`, `loadEventEnd`), Paint and LCP observers, Resource Timing per request, CLS, and INP from an Event Timing observer during scripted interactions.
- **Readiness:** load event plus LCP settled, with no pending same-origin fetch/XHR for 500 ms. Long-lived analytics, websockets and beacons are excluded, so an open analytics connection never makes a page "slow".
- **Thresholds (web.dev, configurable):**

  | Metric | Good | Poor |
  |---|---|---|
  | LCP | ≤ 2.5 s | > 4 s |
  | INP | ≤ 200 ms | > 500 ms |
  | CLS | ≤ 0.1 | > 0.25 |
  | TTFB | ≤ 0.8 s | > 1.8 s |

- **API latency:** p50, p95 and p99 per endpoint template, with optional per-endpoint SLAs from settings.
- **Profiles:** quick (start page and critical APIs), standard (all inspected pages), deep (5 samples, percentiles).
- **Replaces:** `SLOW_MS` and `networkidle` in `live-run.ts:274-300` as the verdict. The old "Slow page" finding becomes the `latency/readiness` rule.

**Implemented:**
- **Rules and engine.** `core/latency-rules.ts` holds the thresholds and ratings. `runner/src/latency.ts` holds the request tracker, the readiness wait and Navigation, Paint, LCP and CLS readings.
- **Measured in two places.** The main window's `open()` replaces the networkidle/`SLOW_MS` verdict (writes `latency.json`); the walk-through measures every inspected page (`site-map.json` → `timing`).
- **Paint needs frames.** Headless Chromium paints only when a frame is requested: unwatched tabs get a tiny screencast, and untrusted paint times are dropped (INCONCLUSIVE).
- **Readiness rule.** "Slow page" is now `performance/latency_readiness` (LOW, a measurement).
- **Tests and report.** One test per page and metric, plus API p50/p95/p99 per endpoint against `QA_API_P95_MS`; the customer report has a page-timing table.
- **Not done:** INP (needs interactions), the deep profile with 5 samples, per-endpoint SLAs in settings.

### 3.7 Report consistency, extended

- `data/consistency.ts` adds checks: planned = executed + skipped + blocked + not executed; assertion totals; every defect has an evidence reference or a documented limitation; report, dashboard and PDF totals come from the run snapshot.
- On any mismatch, the report shows an **integrity warning** instead of a final score.

### 3.8 API contract testing

- **Intake:** an optional "API description" question (OpenAPI JSON/YAML, a Swagger URL or a Postman collection), stored per project.
- **New `packages/runner/src/api/contract.ts`:**
  - operations are discovered from the spec and matched to the observed traffic;
  - for each safe operation (GET/HEAD by default): the status, the response schema (ajv against the spec), Content-Type and the documented error responses are checked;
  - unsafe methods run only on an authorized test environment with test data.
- **Checks:** authentication (no credentials → 401), authorization with a second test account (403 / no other user's data: IDOR), rate limit (429 with Retry-After), idempotency keys where documented.
- **Schemathesis:** optional, in `ai/.venv`, for property-based checks on staging.
- **Acceptance:** a fixture API with a documented 201 that returns 500 fails the status assertion with the schema assertion `NOT_EVALUATED`; a schema drift (field type changed) fails the schema assertion.

**Implemented:**
- **Runner.** `runner/src/api/contract.ts` reads OpenAPI 3 or Swagger 2 (JSON or YAML; `$ref`, `nullable`, base path; literal paths before templates).
- **Where the description comes from.** Discovery at the usual paths, or `plan.apiSpec`, a URL or the text itself.
- **Checks per operation.** `status_documented`, `content_type`, `schema` (ajv; NOT_EVALUATED when it cannot be judged), and `auth_enforced` for secured GETs called again without credentials (at most 20).
- **Accounting.** Operations not exercised are SKIPPED (safe) or BLOCKED (unsafe), and undocumented endpoints are listed. Failures become `http/contract_*` defects, resolved only when the operation is checked again.
- **Output.** `contract.json`, plus a section in the report.
- **Not done:** the intake question in the web app, Postman collections, IDOR with a second account, rate-limit checks, Schemathesis.

### 3.9 Business workflow testing

Builds on `explore/journey.ts`, which already covers browse, cart, checkout, test payment and orders:
- workflows are declared per site type (shop, SaaS, booking, CRM) in `playbooks/*.yaml`;
- each step has assertions on the data it produces (order id, totals, status);
- each workflow is one `TestRecord` group with per-step assertions.

---

## 4. P1: quality engines

| # | Item | Files | Notes |
|---|---|---|---|
| 4.1 | UI/UX rule audit | `uireview.ts` | Add: keyboard-only navigation, focus visibility, sticky header/footer overlap, modal and dropdown behaviour, zoom to 200 %, text truncation, empty and error states. AI ideas stay suggestions. |
| 4.2 | Performance, expanded | `explore/perf.ts` | Record all samples and their variance, cold and warm cache, fixed Lighthouse/Chromium versions in the report, page weight, unused JS/CSS, render-blocking resources, third-party impact, and a historical baseline per route. |
| 4.3 | Visual baselines | new `runner/visual-baseline.ts` | Approved baselines per route, browser and viewport; pixelmatch plus element-level comparison; masks for dates, carousels and avatars; approval in the Defects page. |
| 4.4 | Accessibility, expanded | `explore/a11y.ts` + new keyboard and focus checks | WCAG 2.2 AA tags (`wcag22aa`) as an option; keyboard tab order, focus trap and restore, reflow at 320 px (400 % zoom). Automated checks are a first pass, not a conformance claim. |
| 4.5 | SEO, expanded | `seo.ts`, `seo-rules.ts` | Broken internal links, redirect chains and loops, Open Graph, orphan pages (in the sitemap but not linked), duplicate content hash. |
| 4.6 | Cross-browser route coverage | `grid-run.ts`, `grid-settings.ts` | Grid profiles: smoke (critical routes), standard (one route per template), deep (all eligible), custom. The page limit becomes per profile, and skipped pages are always reported (disclosure done in section 1). |
| 4.7 | Database testing | new `packages/runner/db/` adapters (PostgreSQL first) | Read-only by default. Writes only with an explicitly connected test database: CRUD, constraints, transactions, duplicates, soft delete. |
| 4.8 | Form and input security | new `runner/input-security.ts` | Non-destructive payloads (XSS markers, quotes, unicode, very long input) on authorized test environments only; reflection checks, no exploitation. |
| 4.9 | Third-party integration | `triage.ts`, `journey.ts` | Payment or auth provider failure during checkout or sign-in counts (HIGH); background analytics stays informational. |
| 4.10 | Security layers | `websec.ts` + new scanners | Repository mode (Semgrep, Gitleaks, OSV-Scanner) when a repository is connected. Authorization tests (IDOR) via 3.8. Active ZAP only on an authorized staging URL. |

## 5. P2: advanced, each behind explicit authorization

| Item | Plan |
|---|---|
| Load and stress | k6 scripts generated from the workflows; modes load, stress, spike, soak and capacity; hard stop thresholds (error rate, p95, traffic budget); owner authorization with a maximum traffic budget recorded in the plan. |
| Reliability and resilience | Playwright route interception for API timeouts, 5xx and offline (safe and local to the browser); service-level faults only with the owner's staging tools. |
| Infrastructure | Prometheus and OpenTelemetry readers; correlation shown on a timeline, never claimed as cause. |
| Compatibility and devices | device presets (DPR, touch, orientation); BrowserStack/LambdaTest adapters already exist in settings. |
| File upload and download | type, size and corrupt-file cases; Content-Disposition; download integrity hash. |
| WebSocket / SSE | connect, authenticate, message order, reconnection. |

### Implemented from sections 4 and 5

| Item | Files | What runs now | Still open |
|---|---|---|---|
| 4.1 UI/UX, 4.4 accessibility | `runner/a11y-keyboard.ts`, `uireview.ts`, `explore/a11y.ts` | Tab reachability and keyboard traps (2.1.1, 2.1.2); focus visible (2.4.7, read with transitions off); reflow at 320 px (1.4.10); fixed bars over 30 % of a phone screen. WCAG 2.2 AA axe rules with `QA_AXE_WCAG22=1`. Operated checks are Accessibility tests and site-wide defects. | Focus order, modal focus trap and restore, zoom to 200 % text-only |
| 4.3 visual baselines | `runner/visual-baseline.ts`, `grid-run.ts`, `POST /sessions/:id/visual/approve` | Each grid capture against the site's approved baseline (0.2 %); diff images; approval copies a run's captures. | Approval button in the web app, element-level comparison |
| 4.5 SEO | `seo.ts`, `seo-rules.ts` | Open Graph (suggestion), redirect chains and loops, duplicate content by text hash; a rule added later is never "passed" by an older run. | Orphan pages, broken internal links outside the walk-through |
| 4.6 cross-browser | `grid-run.ts` | The page limit picks the start page, the core journey pages, then one page per template. | Named grid profiles in Settings |
| 4.7 database | `runner/db/postgres.ts` | Read-only catalog checks with `QA_DATA_DATABASE_URL` (READ ONLY transaction, 10 s timeout). Without it, REQUIRES ACCESS. | Write checks (CRUD, transactions) on an approved isolated database, other engines |
| 4.8 input security, 4.10 | `runner/input-security.ts`, `websec.ts` | Exposed `.git`, `.env`, `server-status`, `.DS_Store` matched by content; `security.txt`. Reflected-input marker only with an active, unexpired `plan.securityScope`. | Semgrep, Gitleaks and OSV in repository mode, active ZAP |
| P2 load | `runner/load.ts` | Load, stress, spike and soak with GET only, behind `assertLoadApproval`, paced by rps, with error-rate and p95 stops. | k6 scripts from the workflows, a traffic budget |
| P2 reliability | `runner/resilience.ts` | Browser-side faults (API 503, API hang, third parties down) on the start page; nothing reaches the server. | Service-level faults with the owner's tools |
| P2 infrastructure | `runner/telemetry.ts` | Prometheus `query_range` for the run's window (up, CPU, memory, 5xx share), shown as correlation. Without it, REQUIRES ACCESS. | OpenTelemetry and cloud metrics, the timeline view |

### State & Navigation Coverage Graph

`core/coverage-graph.ts` (`SiteCoverageGraph`) is one graph per session, shared by the walk-through, the explorer (`explore/crawl.ts`, option `coverage`) and the AI agent (`AgentContext.coverage`). It is written to `coverage-graph.json` and `graph.json` → `coverageGraph`.
- **Two-level dedupe.** `normalizeRoute` handles routes: ids become `:id`, query values are dropped, and tracking parameters are dropped. The explorer's fingerprint identifies states: route plus controls, numbers masked; an opened drawer or modal is a new node.
- **Edges.** Each is UNVISITED, VISITED, FAILED or IGNORED, with visits, `leadsTo` and the engine that tested it. Links are keyed by destination route and header/footer controls site-wide; a failure is never hidden by a later success.
- **Explorer.** It still uses its own finer identities among its own actions (two "Add to cart" buttons, a link opening a new tab). It skips what another engine tested, and records visits, `leadsTo` and the result per control.
- **AI prompt.** Each element is tagged ALREADY TESTED, FAILED, NOT TO BE USED or UNTESTED, and the agent's clicks are recorded.
- **Audits once per state.** Pages the walk-through audited with axe, and Lighthouse pages, are marked. A new state opened inside a page (a drawer, modal or tab) gets one axe-core pass (at most 10 per run) when Accessibility is selected.
- **Stats.** Unique states, routes, controls found, tested, failed, ignored, untested, %, states fully explored, site-wide controls tested once, by engine. They appear in the explorer's markdown and in the customer report's functional section.
- **Not done:** an interactive node-edge view in the web app; persisting the graph across runs (the knowledge store keeps page fingerprints today).

### Workflow cache (trajectory cache) with AI self-healing

- **Core and store.** `core/workflows.ts` holds the steps, signatures (site, starting route, goal kind, normalised wording), quest type and template-only values. `data/workflows.ts` with migration `0013_workflow_cache.sql` is the Postgres store; the same `QA_AI_CACHE` and `QA_AI_CACHE_DAYS` apply, and the janitor prunes it.
- **Recording and replay.** `runGoal` records each successful click, fill, hover and goto as a semantic step. `runGoalWithWorkflows` replays a cached task first: no model call, the same `decide()` guardrails, a live-key stop on payment steps, and the end route must match.
- **Self-healing.** On a mismatch the AI runs the task and the new path replaces the old one (`heals` counted). When both fail, the entry is dropped.
- **Not cached.** Checks (verdicts) and tasks while the tester is steering.
- **Reporting.** Counts go to `summary.json` → `agent.workflows`, plus one line in the run's steps.
- **Already deterministic before this:**
  - header and footer links: the walk-through's `link_works` cases, 0 tokens;
  - signed-in state reused by the lanes (`storageState`);
  - Razorpay and Stripe test-mode checkout with the live-key refusal (`journey.ts`, `crawl.ts` `orderPlan`).
- **Not done:** universal cross-site playbooks keyed by pattern rather than by site; Razorpay UPI `success@razorpay` / `failure@razorpay` paths as named cases.

### Universal deterministic engine with AI-planned quests

- **The engine.** It is the existing agent loop (`runGoal`): PERCEIVE (`observe`, numbered `[data-qa-i]` elements), DECIDE (one model action), ACT (`decide()` guardrails, resilient click and fill), within a step budget. It is the same code for every site; the AI only chooses actions.
- **New quests.** `planQuests` (`TestQuest`: goal, check or task, startPath, requiresAuth, maxSteps 3–12, successCriteria) plans from the discovered routes and the start page, after the explorer and walk-through, in the background. Code drops undiscovered start routes, paying, ordering, deleting or cancelling, and duplicates.
- **RESET per quest.** `runQuest` in `live-run.ts` opens the quest's start route; a quest that needs sign-in on a signed-out run is BLOCKED.
- **VERIFY.** 5xx, failed requests and page errors during the quest are attached as bugs (the global listeners already filed them as defects). A failed check becomes an `expectation_failed` defect for review.
- **Loop-breaker.** A state hash (URL plus element list) per step; after two unchanged steps the prompt says STATE_UNCHANGED, and the same action on the same element is refused.
- **Set-of-Mark.** `markedShot` overlays numbered boxes on the viewport screenshot and removes them afterwards.
- **Per-quest audit.** The route a quest ends on gets one axe-core pass when the walk-through did not audit it. Lighthouse stays on the scan profile's key pages (it is too slow per quest).
- **Accounting.** Quests are functional tests (`quest:check`, `quest:task`, source `ai-plan`); a FAILED quest is advisory.
- **Not done:** auth and session management for OAuth walls (sign-in today: the run's account, sign-up, saved storage state).

## 6. Where I would deviate from the plan

- **Not 20 top-level modules.** Keep the 12 cards and add the new capabilities inside them: business workflow inside Functional, form and input security inside Security, files and WebSocket inside Functional/API, compatibility inside Cross-browser. The plan itself suggests this.
- **SHA-1 to SHA-256** is worth doing with identity v2, but it is not a correctness fix on its own (the hash is an identifier, not a security control).
- **"Replace fingerprinting":** most identities are already structured (section 1). v2 is an evolution with a migration that keeps BUG numbers, not a rewrite.
- **Module verdict order (implemented in `core/coverage.ts`):** FAILED is evaluated before PARTIAL, so a confirmed failure is never shown as PARTIAL. A module where nothing reached a result is NOT_TESTED, not PARTIAL.
- **FAILED means confirmed defects (implemented in `data/registry.ts`, checked in `data/consistency.ts`):** a failed check without a confirmed, first-party defect (a third-party error, an INFO rule, a finding still to verify) makes the module WARNING. The defect registry's triage stays the single authority on what is a defect.
- **SEO suggestions pass (implemented in `data/results.ts`):** a rule whose only outcomes are INFO (title length, missing h1, missing canonical) is PASSED with the suggestion noted, not FAILED.

## 7. Order of work and acceptance

1. P0.1 execution contract (adapters only; no behaviour change) → P0.5 coverage → P0.7 consistency.
2. P0.2 assertion engine → P0.3 identity v2 → P0.4 lifecycle v2 (they depend on assertion ids).
3. P0.6 latency, P0.8 API contracts, P0.9 workflows.
4. After each step: the full test suite, the 5+1 consistency benchmark on an idle machine, and one real run each on layerscache.com and the Forever site.

Acceptance targets, from the plan, measured by tests and the benchmark:
- every planned test has a terminal or explicitly pending status;
- dashboard, defects and PDF read the same snapshot (the consistency check passes);
- resolution only by re-executed assertion;
- identical BUG ids across identical runs;
- isolation is disclosed;
- no silent truncation;
- the AI cannot change a verdict.
