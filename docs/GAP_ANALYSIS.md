# Gap analysis (Phase 0, read-only)

Current code (commit `2e60d12`) against the requirements. Status: **exists** / **partial** / **missing**. See [ARCHITECTURE_NOTES.md](ARCHITECTURE_NOTES.md) for how things work today.

## Proposed shape of the change

A new site-agnostic **explore engine**, `packages/runner/src/explore/`, implements the loop `observe → enumerate → classify → act → verify → record`. It is added beside the current engines, not instead of them.
- Web runs get it as a new flow (`explore`) chosen at intake, behind a flag.
- The CLI gets it as `qa explore`.
- `liveRun`, `qa run`, `qa discover` and their tests keep working unchanged.

Once explore has proven itself, the hard-coded auth and journey stages in `live-run.ts` can move into playbooks. That is a later, separate decision.

## 1. Core loop

| Requirement | Status | Where today | Proposed change |
|---|---|---|---|
| Explicit loop, each step logged | **partial** | `liveRun` is a fixed sequence of stages; `runGoal` (`agent.ts` ~270) is an observe → ask → act loop per goal; steps are logged (`step()`) | `explore/loop.ts`: one loop with typed step records (`observe`, `enumerate`, `classify`, `act`, `verify`, `record`), each with element id and reason |
| **observe**: settle (network idle), dismiss cookie banners and modals | **partial** | Network-idle waits throughout; `gotoResilient`; **no cookie-banner or modal dismissal** | `explore/observe.ts`: settle, then dismiss consent banners and modals through a generic catalogue (common consent-framework roots, `[role=dialog]` close buttons, "accept only necessary" first) |
| **enumerate**: every interactable via DOM + accessibility tree, menus incl. 3-dot (expanded), tabs, accordions, iframes, full scroll for lazy content; stable id + text, href, role, type, position, HTML snippet | **partial** | `observe`/`readPage` (`agent.ts` ~60): links, buttons, inputs, selects, `[role=button]`, `[role=link]`, `[onclick]`, pointer-cursor elements; **capped at 40**, top document only (**no iframes**), no accessibility tree, no menu expansion, positional ids (`data-qa-i`) that change per observation; `discovery/inspect.ts` lists forms, buttons and links with CSS selectors | `explore/enumerate.ts`: DOM + `page.accessibility.snapshot()` merged; also tabs, `[aria-haspopup]`, `[aria-expanded=false]`, `details/summary`, overflow icons (kebab / ellipsis / "more"), expanded one at a time to list their items; walks same-origin iframes (`frame.evaluate`), cross-origin frames listed as such; scrolls to the bottom in steps first. **Stable id** = hash of (role, accessible name, tag, href path, nearest landmark, ordinal among equals) |
| **classify (LLM)**: intent from a controlled vocabulary, confidence, reason; only ids from the list | **missing** | The model picks *actions*, not labels; `resolveElement` maps names to elements | `explore/classify.ts`: one batched call per page state returns `{id, intent, confidence, reason}`; ids not in the list are dropped; the intent enum is in the JSON schema; deterministic pre-labels (`href*=forgot` → `forgot_password`, `type=search` → `search`, logout regex → `logout`) skip the model |
| **act**: click/fill/select the chosen element; **seeded Faker** for form data; LLM only says what kind of value | **partial** | `clickResilient` / `fillResilient`; values from the vault or the tester; **the model writes free text** (up to 80 chars); no Faker | `explore/act.ts` + `explore/data.ts`: per-run seed, unique per-run email (`run-<id>+<n>@<test domain>`), names, phones, addresses, pincodes by locale; the model may only return a **field kind** (`email`, `name`, `phone`, `address`, `pincode`, `password_new`, ...). **Dependency question below.** |
| **verify**: deterministic assertions first (URL change, element appears, count/total change, no 4xx/5xx, no JS errors), optional LLM for fuzzy checks; a failed assertion cannot be overridden | **partial** | Network/console errors become defects (`live-run.ts` ~145); CLI workflows have deterministic assertions (`expectText`, `expectNumber`, `checkCartMath`, ... in `runners/playwright.ts`); **web AI checks are decided by the model's verdict** | `explore/verify.ts`: each act produces an `Outcome` (URL/fingerprint change, new or removed elements, counter and total deltas, new 4xx/5xx, new console errors). The LLM judgment is a separate, lower-ranked field that can only turn "pass" into "needs review", never "fail" into "pass" |
| **record** to the knowledge store | **partial** | `app_run_steps`, `app_defects`, `app_run_events` (Postgres) | Store steps with element, intent, action, outcome (see §4) |

## 2. State graph

| Requirement | Status | Where today | Proposed change |
|---|---|---|---|
| Nodes = page states by fingerprint (normalised URL + structural DOM hash ignoring volatile text) | **partial** | `stateFingerprint` (`packages/core/src/catalog/inventory.ts`) used by discovery (state + forms + buttons + link patterns); `pathPattern` collapses ids | Reuse and extend it into `explore/fingerprint.ts` (normalised URL + structural hash of the enumerated list's roles and names, numbers and dates masked) |
| Edges = actions (element id, intent, result) | **partial** | Discovery records `flows` (link / redirect / form / button edges) | `explore/graph.ts`: an edge per act with element id, intent, outcome |
| Per node: seen / acted / not yet tried | **missing** | — | Tracked in the graph |
| Coverage: every interactable acted on once unless a guardrail blocks; stop when none left or budget hit | **missing** | Live run opens ≤4 links; discovery follows links (and the shop flow), not every button | Frontier = untried elements across known states; the loop navigates back to a state (replaying its path) to try the next element; guardrail-blocked elements are counted as "skipped (blocked)" |
| Cycle protection via fingerprint dedupe | **partial** | Discovery's `sameAs` dedupe | Visited-state set plus a per-edge attempt counter |
| Persist graph JSON per run; readable report + Mermaid | **partial** | Discovery's `review.html` (flow catalog), no Mermaid | `graph.json`, a `graph.md` section with a Mermaid `flowchart`, nodes coloured by coverage |

## 3. Expectations and oracles (playbooks)

| Requirement | Status | Where today | Proposed change |
|---|---|---|---|
| YAML playbooks per site type: `auth`, `ecommerce`, `university`, `guidance` | **missing** | Closest: auth and shop rules hard-coded in `live-run.ts` and in `catalog/generate.ts` (login validation, shop cases) | `playbooks/*.yaml`: each capability = intent(s) that must exist on reachable states, plus assertions to run when exercised (e.g. `add_to_cart` → cart count +1). **Dependency question below (YAML parser).** |
| A missing expected capability → an "absent" finding | **missing** | "Login form not found" is an ad-hoc defect | After exploring, every capability without a matching classified element on any reached state becomes `absent`, with the states searched |
| Playbook selectable by config; LLM may suggest a site type; a human value wins | **missing** | Intake asks for flows, not a site type | Intake question + `--playbook` flag; an LLM suggestion from the first pages is shown, never applied over a set value; several playbooks can be combined (e.g. `auth` + `ecommerce`) |
| Core stays site-agnostic | **partial** | Shop and auth selectors in `live-run.ts` | The explore engine contains no site-type selectors; everything type-specific lives in playbooks (intents + assertions) |

## 4. Knowledge store

| Requirement | Status | Where today | Proposed change |
|---|---|---|---|
| Persist runs, steps, graph, assertion outcomes, findings, human corrections | **partial** | Postgres: `app_runs`, `app_run_steps`, `app_run_events`, `app_defects`; CLI history in Postgres or a JSON file store. No graph, assertion outcomes or corrections tables | New tables (migration `0008_knowledge.sql`): `kn_steps`, `kn_states`, `kn_edges`, `kn_assertions`, `kn_findings`, `kn_labels` (intent cache), `kn_corrections`. **Store choice question below.** |
| Cache intent labels by domain + element signature + page fingerprint; skip the LLM on repeat | **partial** | `app_ai_decisions` caches **actions** keyed by goal + full page text (brittle, unverified) | `kn_labels` keyed `(domain, element_signature, state_fingerprint)` with intent, confidence, source (`verified` / `human` / `llm_unverified`), `last_verified_at` |
| Retrieval: relevant past verified steps as few-shot examples | **missing** | — | Top-k verified steps for the same domain and playbook, by intent and element-text similarity, inserted into the classify prompt |
| Dataset export (JSONL) | **missing** | — | `qa knowledge export --out steps.jsonl` (verified and human-confirmed steps only) |
| Learn only from verified outcomes or human labels | **missing** (opposite today) | The decision cache stores any accepted action | Labels from the LLM are used for this run only and stored as `llm_unverified`; they become reusable only after an act on that element passed its assertions, or a human confirms them |
| Confidence + last-verified; expire / re-check on fingerprint change | **partial** | TTL by last use only | Re-check when the state fingerprint changes or `last_verified_at` is older than N days |
| Human correction that overrides everything | **missing** | — | `qa knowledge label <domain> <signature> <intent>`, plus a small screen in the web app |
| Never modifies its own source | **exists** | Nothing writes code; data only | Keep: playbook *suggestions* go to a review file, not into `playbooks/` |

## 5. Guardrails

| Requirement | Status | Where today | Proposed change |
|---|---|---|---|
| Same-domain scope + allow-list | **exists** | `app_scope_domains`, route handler in `live-run.ts`, egress proxy, `assertInScope` | Reuse |
| Destructive intents: open the flow, verify it opens, do not confirm | **partial** | `policy.ts` **blocks** logout, delete and pay outright; place order only with approval + COD | New policy class `open_only`: a click that *opens* a destructive flow (a cancel-order dialog, a delete-account page) is allowed; the confirming control inside it is refused. **Conflicts with today's logout block; question below.** |
| Staging/test only; refuse a configured production list | **missing** | — | `QA_PRODUCTION_HOSTS` (and a workspace setting); intake and run start refuse those hosts |
| Payments: gateway test mode, documented test cards, iframes, fixed test OTPs; never real cards | **missing** (opposite today) | Payments are never attempted; payment fields are never filled | Opt-in per run and per gateway (Stripe / Razorpay test mode detected from the page's publishable key prefix), the gateway's published test cards only, iframe filling. **Question below.** |
| Budgets: steps, depth, time, LLM spend | **partial** | Time, AI calls, steps per goal; no depth or money | Add `maxSteps`, `maxDepth` and `maxLlmCost` (USD from configured token prices per model; free tiers count as 0) |
| Collect 4xx/5xx and console errors every step, attach to findings | **exists** | `live-run.ts` listeners → defects | Attach the ones that happened during each step to that step's record |

## 6. Reporting

| Requirement | Status | Where today | Proposed change |
|---|---|---|---|
| `report.json` + `report.md` per run | **missing** (other formats exist) | Web: `defects.json` + PDF; CLI: `report.html` + `findings.json` | Write both, in addition to the current outputs |
| Per page and per element: `pass` / `fail` / `absent` / `skipped`, evidence (screenshot, URL, failed assertion) | **missing** | Defects only; no per-element status | From the graph and assertion records |
| The graph, coverage %, LLM cost | **missing** | AI call counts and durations only | Graph section, coverage = acted / (enumerated − blocked), cost per the budget above |
| Every decision logged with element id and reason; failing run can be replayed | **partial** | Step log with text; agent steps with reasons; Playwright trace | `decisions.jsonl` (step, state, element id, intent, action, value kind and seed, outcome) and `qa explore --replay <run>` |

## Tests and fixtures

- Mock LLM: the existing pattern of tiny HTTP servers returning scripted JSON works; a classifier mock that answers from element text will be added.
- Fixture site needed: login page with forgot-password and signup links, signup page, a shop (add to cart, cart count, total), a page with a 3-dot overflow menu, a hidden tab, an accordion, a same-origin iframe, a lazy-loaded section, and a **variant login page without a signup link** (for the "absent" test). `tests/fixtures/shop-site.ts` covers part of the shop and is a good base.

## Questions before I change code

1. **Knowledge store: SQLite or Postgres?** Everything persistent is in Postgres today (web app and CLI with `DATABASE_URL`), with a JSON file store as the CLI fallback. Adding SQLite needs a new native dependency (`better-sqlite3`) or Node 24's built-in `node:sqlite`, which is still marked experimental. **My suggestion:** Postgres tables, plus a SQLite file only for CLI runs without `DATABASE_URL`, using built-in `node:sqlite` (no new dependency).
2. **Faker:** may I add `@faker-js/faker`? It's the standard seeded generator with locale-aware names, addresses, phones and pincodes; writing our own would be weaker. Pure JS, MIT licence, dev and runtime dependency of `packages/runner`.
3. **YAML:** may I add `yaml` (eemeli/yaml, no dependencies) to read playbooks? Or should playbooks be JSON so no dependency is needed?
4. **Logout and destructive flows:** today logout is **always refused**, so the test account's session survives the run. Your spec says "open the flow, verify it opens, do not confirm". For logout, opening the flow *is* logging out. Should logout be clicked last (at the end of the run), or remain blocked and be reported as "skipped (blocked)"?
5. **Payments:** today no payment is ever attempted, and only a Cash on Delivery test order can be approved. Do you want gateway test-mode payments implemented now? That means Stripe/Razorpay test cards typed into their iframes, only when the page's key proves test mode. Or later, as a separate step?
6. **Production list:** your current real target (`foreverfrontend-sigma.vercel.app`) is a beta site you test live. Should it be treated as a test environment (allowed), with the production list empty by default?
7. **Where explore runs:** OK to add it as a new **web flow** (`explore`, opt-in at intake) and a new **CLI command** (`qa explore`), leaving the current web run and `qa run` unchanged? Or should explore *replace* the current public/auth/journey stages in web runs once it passes the tests?
8. **AI checks that the model judges today** (planned checks and tester expectations): under the new principle, should they stay as "fuzzy checks" that can only produce "needs review", or should planned checks be removed in favour of playbook assertions?
9. Your last "Done means" bullet is cut off: *"Switching the playbook from `ecommerce` to `university or any different kind of websites include all the websites…`"*. I read it as: switching the playbook changes the expected capabilities and assertions (and so the "absent" findings) **without code changes**, and the playbook set should cover the kinds of sites you test. Is that right, and which site types besides `auth`, `ecommerce`, `university` and `guidance` do you want in the first set?
