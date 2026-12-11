# Consistency benchmark

Generated 2026-12-11T19:01:10.361Z by `scripts/consistency-benchmark.ts`: the real run pipeline (`liveRun` → defect registry)
on a generated 30-page shop with seeded bugs (`tests/fixtures/wice-site.ts`), scan profile *standard*, the seven default testing modules (functional, performance, API, visual, accessibility, SEO, cross-browser; the grid runs in the worker and is not part of this benchmark), no AI model
(every difference comes from the engine). 5 runs on the identical site, then one run after the site changed
(seeded bugs fixed, a new page answering 503).

> **Note.** This result was recorded while a full real run (layerscache.com, one hour) used the same machine, which
> slowed runs 2–5 about threefold and caused the drift below: a page-speed measurement under CPU load, one run whose
> test-account sign-up did not finish (fewer pages checked), and a flaky page promoted without a re-check. The rules were
> fixed afterwards (Lighthouse median of 3 runs; a recurring, never-reproduced failure is INTERMITTENT either way; sign-in
> recorded per run). Re-run `scripts/consistency-benchmark.ts` on an idle machine for the current result.

## Result

| Check | Result |
|---|---|
| Same unique defects (same BUG ids) in all 5 identical runs | **no** |
| Same active count in runs 2–5 (steady state) | **no** (7, 7, 7, 8, 8) |
| Active count, run 1 → run 2 | 7 → 7 (unchanged) |
| No new defects after run 1 on the unchanged site | **no** (0, 1, 0, 0) |
| Report consistency check passed in every run | **yes** |
| Modified site: the new bug is detected as new | **yes** (2 new) |
| Modified site: fixed bugs are resolved (re-checked, not seen) | **yes** (7 resolved) |

## Runs

| Run | Time | Outcome | Raw findings | Unique defects seen | Active (by severity) | New / still present / resolved / reopened | Consistency |
|---|---|---|---|---|---|---|---|
| Run 1 (same site) | 181 s | defect_detected | 102 | 15 | 7 (1 critical, 1 high, 4 medium, 1 low) | 15 / 0 / 0 / 0 | yes (241 checks) |
| Run 2 (same site) | 503 s | defect_detected | 102 | 15 | 7 (1 critical, 1 high, 4 medium, 1 low) | 0 / 15 / 0 / 0 | yes (241 checks) |
| Run 3 (same site) | 531 s | defect_detected | 103 | 16 | 7 (1 critical, 1 high, 4 medium, 1 low) | 1 / 15 / 0 / 0 | yes (243 checks) |
| Run 4 (same site) | 480 s | defect_detected | 80 | 8 | 8 (2 critical, 1 high, 4 medium, 1 low) | 0 / 8 / 0 / 0 | yes (197 checks) |
| Run 5 (same site) | 302 s | defect_detected | 103 | 16 | 8 (2 critical, 1 high, 4 medium, 1 low) | 0 / 16 / 0 / 0 | yes (243 checks) |
| Run 6 (seeded bugs fixed, one new bug) | 279 s | defect_detected | 96 | 9 | 4 (1 critical, 2 medium, 1 low) | 2 / 7 / 7 / 0 | yes (229 checks) |

## Registry after the last run

| ID | Severity | Status | Defect |
|---|---|---|---|
| BUG-0001 | CRITICAL | RESOLVED | HTTP 500 from GET /flaky |
| BUG-0002 | CRITICAL | RESOLVED | HTTP 500 from GET /status |
| BUG-0003 | HIGH | SUSPECTED | Explore: ecommerce/cart_count_goes_up failed on "Add to cart" |
| BUG-0004 | HIGH | RESOLVED | The profile saves Mobile number, Address: after saving and reloading, these were lost: Mobile number ("empty") |
| BUG-0005 | MEDIUM | RESOLVED | Accessibility: image-alt (Images must have alternative text) |
| BUG-0006 | MEDIUM | RESOLVED | Accessibility: label (Form elements must have labels) |
| BUG-0007 | MEDIUM | OPEN | HTTP 404 from GET /old-terms |
| BUG-0008 | MEDIUM | OPEN | SEO: Page has no viewport meta tag |
| BUG-0009 | LOW | OPEN | SEO: Page has no meta description |
| BUG-0010 | INFO | OPEN | Console: resources answered 404 |
| BUG-0011 | INFO | RESOLVED | Console: resources answered 500 |
| BUG-0012 | INFO | OPEN | SEO: Page has no canonical URL |
| BUG-0013 | INFO | SUSPECTED | Suggestion (not found on the site): A way to book a session or appointment |
| BUG-0014 | INFO | SUSPECTED | Suggestion (not found on the site): A way to recover a forgotten password |
| BUG-0015 | INFO | SUSPECTED | Suggestion (not found on the site): The counsellors, mentors or experts |
| BUG-0016 | LOW | RESOLVED | Page speed · /: Total Blocking Time 1562 ms (poor above 600 ms) |
| BUG-0017 | CRITICAL | OPEN | HTTP 503 from GET /gift-cards |
| BUG-0018 | INFO | NEEDS_VERIFICATION | Console: resources answered 503 |

## Differences between identical runs

- Run 1 (same site): BUG-0001, BUG-0002, BUG-0003, BUG-0004, BUG-0005, BUG-0006, BUG-0007, BUG-0008, BUG-0009, BUG-0010, BUG-0011, BUG-0012, BUG-0013, BUG-0014, BUG-0015
- Run 2 (same site): BUG-0001, BUG-0002, BUG-0003, BUG-0004, BUG-0005, BUG-0006, BUG-0007, BUG-0008, BUG-0009, BUG-0010, BUG-0011, BUG-0012, BUG-0013, BUG-0014, BUG-0015
- Run 3 (same site): BUG-0001, BUG-0002, BUG-0003, BUG-0004, BUG-0005, BUG-0006, BUG-0007, BUG-0008, BUG-0009, BUG-0010, BUG-0011, BUG-0012, BUG-0013, BUG-0014, BUG-0015, BUG-0016
- Run 4 (same site): BUG-0001, BUG-0002, BUG-0007, BUG-0008, BUG-0009, BUG-0010, BUG-0011, BUG-0012
- Run 5 (same site): BUG-0001, BUG-0002, BUG-0003, BUG-0004, BUG-0005, BUG-0006, BUG-0007, BUG-0008, BUG-0009, BUG-0010, BUG-0011, BUG-0012, BUG-0013, BUG-0014, BUG-0015, BUG-0016
