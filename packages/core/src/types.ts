export type Classification = "Confirmed" | "Potential" | "Needs Review";
export type Kind = "product_defect" | "test_failure" | "environment_failure" | "inconclusive";
export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Category = "functionality" | "reliability" | "security" | "uiux";
export type ToolName = "playwright_browser" | "api_checks" | "static_scan" | "security_baseline" | "project_scripts" | "visual_grid";

export interface Finding {
  run_id: string;
  target: string;
  commit: string;
  environment: string;
  tool: string;
  tool_version: string;
  test_name: string;
  status: "failed" | "error";
  severity: Severity;
  classification: Classification;
  kind: Kind;
  category: Category;
  summary: string;
  expected: string;
  actual: string;
  reproduction_steps: string[];
  location: { route?: string; endpoint?: string; method?: string; file?: string; line?: number };
  evidence_refs: string[]; // paths relative to run dir
  raw_output_ref: string;
  fingerprint: string;
  confidence: number; // 0..1
  timestamp: string;
  exception?: string; // normalized input for fingerprint
}
export type RawFinding = Omit<Finding, "run_id" | "target" | "commit" | "environment" | "fingerprint" | "timestamp" | "tool_version" | "raw_output_ref"> & { raw_output_ref?: string };

export interface ExecutedCheck { test_name: string; category: Category; tool: string; status: "passed" | "failed" | "error" | "skipped" | "flaky"; detail?: string } // flaky: failed on one attempt, passed on the other

export interface RunnerResult {
  tool: ToolName;
  tool_version: string;
  environment: string;
  checks: ExecutedCheck[];
  findings: RawFinding[];
  raw_output_ref: string; // relative to run dir
  limitations: string[];
  duration_ms: number;
  error?: string; // runner-level failure => environment_failure
  /** Where the step ran (Phase 3): tier, sandbox timings and what the egress proxy allowed or blocked. */
  /** Self-healing locators: what each working selector's element looks like (playwright_browser), carried to the next run. */
  locatorMemory?: Record<string, { role?: string; name?: string; label?: string; text?: string; testId?: string; placeholder?: string; tag?: string }>;
  sandbox?: { tier: "local" | "docker" | "microvm"; id: string; startMs: number; execMs: number; collectMs: number; stopMs: number; egress: { allowed: number; blocked: number; blockedHosts: string[] }; note?: string };
}

type StepBase =
  | { action: "goto"; url: string }
  | { action: "fill"; selector: string; value: string; frame?: string }
  | { action: "click"; selector: string; frame?: string; waitFor?: { contains: string; timeoutMs?: number }; allowIrreversible?: boolean } // waitFor: wait for the API response triggered by the click
  | { action: "expectText"; selector: string; text: string }
  | { action: "fillEnv"; selector: string; env: string; frame?: string }          // value read from env var QA_SECRET_* at run time; never stored in reports
  | { action: "expectUrlNot"; contains: string }                    // e.g. still on /login after submit = failure
  | { action: "expectUrlContains"; contains: string }
  | { action: "expectCount"; selector: string; min: number }                // e.g. product cards listed >= min
  | { action: "checkImages" }
  | { action: "pageChecks" }                                                  // console, network, speed, a11y and fit checks on the CURRENT page (logged-in pages)
  | { action: "gotoUnlessAt"; url: string }                                   // go to url only if not already there (records where login landed)                                                 // fails if any <img> failed to load
  | { action: "capturePanel"; tab: "network" | "console" | "bugs" | "steps" } // screenshot of the tester panel view
  | { action: "expectVisible"; selector: string }
  | { action: "ifUrlContains"; contains: string; then: Step[] }     // conditional branch, e.g. login failed -> register
  | { action: "expectValidation"; text?: string; native?: boolean }   // native: a field must be flagged invalid by the browser (wording ignored)                         // an invalid field or visible alert (containing text, if given)
  | { action: "rememberNumber"; selector: string; key: string }              // e.g. the cart badge count before adding
  | { action: "expectNumber"; selector: string; key: string; delta: number } // e.g. cart count = remembered + 1
  | { action: "checkCartMath" }
  | { action: "scrollPage" }                                                  // scroll the whole page (lazy content loads), then back to top
  | { action: "clearSession" }                                                // drop cookies and storage = log out                                               // total = subtotal + shipping
  | { action: "wait"; ms: number };
/** optional: true => a failing step is logged but does not fail the workflow. */
export type Step = StepBase & { optional?: boolean; tc?: string; soft?: boolean }; // soft: a failed check fails its case (with a screenshot) but later steps still run // tc: test-case id this step belongs to
export interface ApiCheck { name: string; method: "GET" | "HEAD" | "OPTIONS"; path: string; expectStatus: number; expectJson?: Record<string, unknown>; }
export interface QaConfig {
  name: string;
  baseUrl: string;
  startCommand?: string;
  routes: string[];
  workflows: { name: string; steps: Step[]; negative?: boolean }[]; // negative: 4xx responses are EXPECTED (invalid input); 5xx still fail
  api: ApiCheck[];
  retries?: number; // fixed retry policy: re-run a failed route/flow once and mark disagreeing results as flaky
  /** Cross-browser visual grid (Phase 6). Present = the visual_grid tool runs. */
  visual?: VisualConfig;
  /** Pull-request runs (Phase 8): how changed files map to routes, workflows and API checks. */
  impact?: ImpactConfig;
}
export interface ImpactRule { files: string; routes?: string[]; workflows?: string[]; api?: string[]; full?: boolean; why?: string }
export interface ImpactConfig {
  rules?: ImpactRule[];   // explicit mappings, checked first (glob: *, **, ?)
  ignore?: string[];      // files that never affect the running site (added to the defaults: docs, tests, markdown, CI)
  shared?: string[];      // files every page uses: a change runs everything (added to the defaults: server, layout, styles, lockfiles)
}
export type VisualBrowser = "chromium" | "firefox" | "webkit";
export type VisualViewport = "desktop" | "tablet" | "phone";
export interface VisualConfig {
  routes?: string[];            // default: the config's routes
  browsers?: VisualBrowser[];   // default: all three
  /** Phase 9: any browser targets instead of browsers: "chrome", "msedge" (installed here), "server:<name>" (a VM),
   *  "browserstack:safari-macos", "lambdatest:chrome-android"... (`qa browsers` lists them). */
  targets?: string[];
  viewports?: VisualViewport[]; // default: all three
  mask?: string[];              // CSS selectors of areas that change on every load (dates, ads, carousels)
  maxDiffRatio?: number;        // share of pixels that may differ from the baseline (default 0.002 = 0.2 %)
  fullPage?: boolean;           // whole page (default true, at most 4000 px tall)
}

export interface Scope {
  allowedHosts: string[]; // hostnames the run may touch
  allowPrivate: boolean;  // explicit opt-in for localhost/private ranges (demo/local only)
  authorizedBy: string;   // attestation recorded in the run
}

export interface StackReport { languages: string[]; frameworks: string[]; packageManagers: string[]; scripts: Record<string, string>; confidence: number; evidence: string[]; supported: boolean; }
export interface PlanStep { id: string; tool: ToolName; args: Record<string, unknown>; rationale: string; timeout_s: number; }
export interface Plan { stack: StackReport; steps: PlanStep[]; planner: "deterministic" | "llm"; notes: string[]; unsupported: string[]; }
