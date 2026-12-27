/** Live run telemetry: network entries, defects and the events streamed to the panel. */
export interface NetEntry {
  id: number; method: string; url: string; status: number; type: string; ms: number; failure?: string; startedAt: string;
  requestHeaders?: Record<string, string>; requestBody?: string; responseHeaders?: Record<string, string>; responseBody?: string; mime?: string;
  initiator?: string; // script (file:line) that made the request, from the DevTools protocol
}
export interface Defect { id: string; kind: "http_5xx" | "http_4xx" | "request_failed" | "console_error" | "page_error" | "check_failed" | "ui_error" | "expectation_failed"; title: string; detail: string; url: string; at: string; screenshot?: string; consoleShot?: string; networkShot?: string; highlighted?: boolean; requestId?: number; step?: string; source?: "rules" | "ai";
  /** WICE verification: confirmed (reproduced in a fresh browser, objective check), suspected, not reproduced, unverified. */
  verification?: "confirmed" | "suspected" | "not_reproduced" | "unverified"; verificationNote?: string;
  /** The regression test file written for a confirmed bug (relative to the run folder). */
  regression?: string;
  /** Why this is known not to be a defect (kept in the registry as a false positive, not counted). */
  falsePositive?: string;
  /** Where an explore-engine finding came from (playbook, check, element, axe impact): the defect registry's stable identity. */
  origin?: { playbook?: string; check?: string; element?: string; rule?: string; impact?: string } }
/** WICE progress for the dashboard: discovery, testing and verification counted separately. */
export interface WiceProgress { pages: number; inspected: number; light: number; reused: number; /** checked in this run (not reused) */ inspectedNow?: number; /** distinct problems among the failed cases */ problems?: number; /** distinct test cases run (executed counts page checks) */ casesRun?: number; elements: number; components: number; cases: number; executed: number; passed: number; failed: number; skipped: number; deferred: number; a11y: number; confirmed?: number; suspected?: number; notReproduced?: number; unverified?: number; regression?: number; ms: number }
/** The manager and its worker lanes (the live agent view). */
export interface AgentsView { queued: number; started: number; done: number; failed: number; deferred: number; lanes: { lane: number; state: "idle" | "busy" | "closed"; task?: string; kind?: string; since?: number; done: number; failed: number }[] }
export type LiveEvent =
  | { type: "frame"; data: string }
  | { type: "nav"; url: string }
  | { type: "step"; text: string; status: "info" | "pass" | "fail" | "warn"; at: string }
  | { type: "net"; entry: NetEntry }
  | { type: "defect"; defect: Defect }
  | { type: "state"; state: string }
  | { type: "phase"; phase: "plan" | "act" | "verify" | "report" }
  | { type: "module"; module: string; label: string; index: number; total: number; status: "running" | "done"; /** the module's own numbers so far (label → value), sent as they change and when it ends */ stats?: Record<string, string | number> } // the testing module running now, in the fixed module order
  | { type: "browser"; state: "closed" } // every module that uses the browser is done: the live browser is closed
  | { type: "chat"; id?: number; delta?: string; status?: string; done?: boolean } // chat: a new message, or a streamed AI reply (piece / status / done)
  | { type: "ai"; state: "start" | "end"; label: string; at: string; ms?: number; ok?: boolean } // a model call started / ended ("AI is thinking")
  | { type: "grid"; cell: GridCell } // one browser x screen size of the cross-browser grid changed state
  | { type: "wice"; progress: WiceProgress } // the walk-through's counters
  | { type: "agents"; agents: AgentsView }; // the manager's lanes

/**
 * One cell of the cross-browser grid: one browser at one screen size, run in its own sandbox (its own machine-like
 * environment: container or microVM, own network, own egress proxy, own browser profile, own output folder).
 */
export interface GridCell {
  id: string;                     // "firefox-phone"
  browser: string; viewport: "desktop" | "tablet" | "phone"; width: number; height: number;
  status: "queued" | "starting" | "running" | "done" | "error" | "skipped";
  isolation?: "microvm" | "docker" | "local"; sandbox?: string; // the sandbox that ran it (removed afterwards)
  pages?: number; /** Pages finished so far. */ pagesDone?: number; issues?: number; titles?: string[];          // issues found in this cell (first few titles)
  thumb?: string;                 // small capture of the first page (data: URL)
  shot?: string;                  // full capture, served from the run folder
  ms?: number; error?: string; version?: string;
}
