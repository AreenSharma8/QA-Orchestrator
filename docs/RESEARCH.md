# Research: open-source tools and how they make results consistent (9 December 2026)

Sources were read on 9 Dec 2026: official docs, GitHub repositories (licences and activity from the GitHub API), and launch articles. Each section ends with **what we take from it**. "Verified" means read in the project's own docs or code; "claim" means stated by the vendor without public implementation detail.

## 1. How mature tools keep a defect's identity stable

This is the core of our inconsistency problem (30 → 4 → 14 → 8 defects on an unchanged site).

| Tool | Identity mechanism (verified) | Lesson |
|---|---|---|
| **Sentry** (docs.sentry.io, "Issue Grouping") | Every event has a fingerprint; events with the same fingerprint are one issue. Order: explicit fingerprint → stack trace (only in-app frames, unrelated frames ignored) → exception → message. | Fingerprint from **stable structure** (where + what), never from the message text alone. Strip volatile parts. |
| **Allure Report** ("History and retries") | Same test across runs = same `testCaseId` (or fully-qualified name) **plus parameters**. Retries in one launch are grouped; history links launches. | Identity = what was checked + its parameters. A rename must not create a new identity. |
| **Allure TestOps** ("Flaky test detection") | A test is **flaky** when it has at least **3 status transitions in its 10 most recent executions**. | A concrete, deterministic INTERMITTENT rule. |
| **ReportPortal** (Analysis docs) | Unique Error Analysis clusters failures by normalized error log; Auto-Analysis labels new failures from previously triaged ones ("To investigate" otherwise). | Triage once, reuse the decision for the same fingerprint. |
| **Lighthouse CI** (`urlReplacementPatterns`) | Masks ports and UUIDs in URLs before comparing builds: `s#:[0-9]{3,5}/#:PORT/#`, UUID → `UUID`. | Normalize volatile URL parts before fingerprinting. |

**Our design:** fingerprint = SHA-1 of `project + category + check + normalized route template + element key + rule/condition`. Element key is our existing stable `keyOf()` (role + accessible name + URL template), never a CSS `nth-child` path. Messages are normalized (numbers, hex, UUIDs, ports removed). Statuses: OPEN → (not observed but re-check passes) RESOLVED → (observed again) REOPENED; INTERMITTENT by the TestOps rule over our observation history; NOT_REPRODUCED and SUSPECTED from our verification labels.

## 2. Browser and AI automation

| Project | Licence · stars | What it does (verified) | Overhead | Overlap with us | Decision |
|---|---|---|---|---|---|
| **Playwright** | Apache-2.0 · 102k | Browser automation; `ariaSnapshot()`, tracing, HAR | Our base | — | **Keep** |
| **Playwright Test Agents** | Apache-2.0 | `npx playwright init-agents --loop=claude\|codex\|copilot\|opencode\|vscode` writes three agent definitions (planner → Markdown plan in `specs/`, generator → `tests/*.spec.ts`, healer → runs and repairs failing tests) plus an MCP config (`playwright run-test-mcp-server`). Driven from an AI coding tool, not callable from a run. | None at run time | `regress.ts` writes specs; no healing | **Complement**: initialise for maintaining our regression specs; not inside runs |
| **Midscene.js** (ByteDance) | MIT · 15.9k | Vision-model agent: `aiAct`, `aiAssert`, `aiQuery`; **caches plans keyed by the prompt and element XPaths**, verifies the XPath on reuse, falls back to the model when stale; **never caches query/assert results** | One model call per uncached step | AI agent (`agent.ts`) | Adopt its rule: cache actions, never cache verdicts |
| **Stagehand** (Browserbase) | MIT · 26.3k | `act/extract/observe` on CDP; local `cacheDir` caches actions ("consistent execution across runs"), self-healing on by default; server cache only on Browserbase | As Midscene | Browser Use lane | **Replace the Python lane later** (TypeScript, same browser) |
| **SkyTest Agent** (Oursky) | MIT · 35 | Next.js app: natural-language steps on Midscene + Playwright | — | AI agent | Skip (small; duplicates) |

**Lesson for consistency:** AI may choose *what to click*, cached so repeat runs repeat; AI must not decide *whether it failed*. Our design already keeps verdicts deterministic; we add caching of the agent's planned checks per site so repeat runs check the same things.

## 3. Page performance

| Project | Licence · stars | Mechanism (verified) | Decision |
|---|---|---|---|
| **Lighthouse CI** | Apache-2.0 · 7.2k | `numberOfRuns` default **3** (5 recommended), assertions on the **median** (`aggregationMethod: median \| median-run \| optimistic \| pessimistic`), budgets via `maxNumericValue` | **Adopt the method**: run Lighthouse 3× per page and use the median (we run it once today) |
| **sitespeed.io** (Browsertime) | MIT · 5.1k | Repeated iterations, median run; HAR waterfall with DNS / connect / SSL / TTFB phases; visual metrics (Speed Index, Visual Complete 85/95/99); long tasks / TBT | **Later** for waterfall and DNS/TCP/TLS phases; our HAR already holds the timing phases |

## 4. Load and stress

| Project | Licence · stars | Mechanism (verified) | Decision |
|---|---|---|---|
| **Grafana k6** | **AGPL-3.0** · 32.5k | JS scenarios (`constant-vus`, `ramping-vus`, `ramping-arrival-rate`), thresholds (`http_req_failed: ['rate<0.01']`, `p(95)<…`), **`abortOnFail`** stops the test as soon as a threshold fails; summary with p90/p95/p99, DNS/connect/TLS/waiting split | **Add (opt-in)** as an external binary (AGPL: run, don't bundle); always with `abortOnFail` and owner-agreed limits |
| **Locust** | MIT · 28.3k | Python, user classes, web UI | Alternative if AGPL is unacceptable |
| **JMeter / Gatling** | Apache-2.0 | JVM, GUI/DSL | Skip (heavier, JVM) |

## 5. API

| Project | Licence · stars | Mechanism (verified) | Decision |
|---|---|---|---|
| **Schemathesis** | MIT · 3.9k | From an OpenAPI/GraphQL schema, generates valid and invalid inputs. Named checks: `not_a_server_error` (5xx), `status_code_conformance`, `response_schema_conformance`, `negative_data_rejection`, `ignored_auth`, **`object_level_authorization`** (IDOR), `use_after_free`; stateful workflows | **Add when the site exposes OpenAPI**; otherwise mirror these checks on captured API calls (our probe), same names in our findings |
| **Pact** | not recognised by GitHub · 1.8k | Consumer-driven contracts between services | Skip (needs the owner's services) |

## 6. Security

| Project | Licence · stars | Mechanism (verified) | Decision |
|---|---|---|---|
| **OWASP ZAP** | Apache-2.0 · 16.4k | Automation Framework (YAML jobs: spider — parses `sitemap.xml` and `robots.txt` by default —, ajax spider, passive scan, active scan, reports), authentication contexts, **Access Control Testing** add-on (which user can reach which URL) | **Keep** passive baseline; active scan and access-control only with explicit authorization |

## 7. Accessibility

| Project | Licence | Decision |
|---|---|---|
| **axe-core / @axe-core/playwright** | MPL-2.0 | **Done** (official package, legacy mode, WCAG 2.0/2.1 A/AA). WCAG 2.2 tags (`wcag22aa`) can be added. |

## 8. Observability (infrastructure questions)

| Project | Licence | Use |
|---|---|---|
| **OpenTelemetry** | Apache-2.0 | If the owner instruments the backend, traces link a slow page to the slow query |
| **Prometheus** | Apache-2.0 | If the owner exposes metrics, read CPU/RAM/DB pool/queue during a load test |
| **Grafana** | AGPL-3.0 | Not needed: our dashboard shows results |

A public URL alone cannot measure load balancing, CPU, DB pools or failover; the report says **REQUIRES ACCESS** for those.

## 9. Simulithic (YC F26)

Verified (YC profile, launch article 21 Oct 2026): founders Ryan Ning and Satyam Singh; `simulithic map` explores an app from a URL; `simulithic qa` runs flows while coding, in CI (PR comments) and in production every 30 minutes with Slack alerts; isolated VMs for macOS, Windows, iOS, Android and network speeds. **Claims without public detail**: "no maintenance", agents adapting to UI changes. **Unknown**: how defects are verified, deduplicated or scored. Not open source.

What we take: the **flow** (a user journey) as the unit of a test, and PR comments as a later delivery channel.

## 10. Design reference: layerscache.com (for the web app redesign)

Read with Firecrawl's branding extraction (confidence 0.99):

| Token | Value |
|---|---|
| Background | `#F6F8F2` (paper) |
| Text | `#4B574A`; ink `#13231C` / `#0E1A15` / `#08110D` |
| Primary / accent | lime `#A9C93A`, `#D3F15D` |
| Headings | **Archivo**, heavy, uppercase, condensed (88 px hero, 57.6 px section) |
| Body | **Space Grotesk** 14 px |
| Mono labels | **JetBrains Mono** |
| Radius | 14 px cards, 10 px buttons; 4 px spacing unit |
| Buttons | primary lime with a 1 px inset ink ring; secondary ink with light text |
| Tone | modern, high energy, developer audience; mono "eyebrow" labels, grid lines, isometric layer illustration |

## 11. What changes in our system because of this research

1. **Fingerprints like Sentry, identity like Allure:** stable structure, normalized; parameters (route template, element key) part of the identity.
2. **Flaky rule from Allure TestOps:** ≥ 3 status transitions in the last 10 observations → INTERMITTENT.
3. **Triage once, reuse (ReportPortal):** a fingerprint keeps its triage (severity, false positive, won't fix) across runs.
4. **Performance by median of 3 (Lighthouse CI)**, reported as measurements with ranges, never as defects with stable identity.
5. **Load with k6 thresholds + `abortOnFail`** (opt-in, authorized).
6. **API checks named like Schemathesis** (`not_a_server_error`, `ignored_auth`, `object_level_authorization`), mirrored on captured calls when no schema exists.
7. **Cache what AI decides to do, never what it judges** (Midscene, Stagehand).
