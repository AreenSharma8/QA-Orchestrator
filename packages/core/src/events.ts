/** Live run telemetry: network entries, defects and the events streamed to the panel. */
export interface NetEntry {
  id: number; method: string; url: string; status: number; type: string; ms: number; failure?: string; startedAt: string;
  requestHeaders?: Record<string, string>; requestBody?: string; responseHeaders?: Record<string, string>; responseBody?: string; mime?: string;
  initiator?: string; // script (file:line) that made the request, from the DevTools protocol
}
export interface Defect { id: string; kind: "http_5xx" | "http_4xx" | "request_failed" | "console_error" | "page_error" | "check_failed" | "ui_error" | "expectation_failed"; title: string; detail: string; url: string; at: string; screenshot?: string; consoleShot?: string; networkShot?: string; highlighted?: boolean; requestId?: number; step?: string; source?: "rules" | "ai" }
export type LiveEvent =
  | { type: "frame"; data: string }
  | { type: "nav"; url: string }
  | { type: "step"; text: string; status: "info" | "pass" | "fail" | "warn"; at: string }
  | { type: "net"; entry: NetEntry }
  | { type: "defect"; defect: Defect }
  | { type: "state"; state: string }
  | { type: "phase"; phase: "plan" | "act" | "verify" | "report" }
  | { type: "chat"; id?: number; delta?: string; status?: string; done?: boolean } // chat: a new message, or a streamed AI reply (piece / status / done)
  | { type: "ai"; state: "start" | "end"; label: string; at: string; ms?: number; ok?: boolean } // a model call started / ended ("AI is thinking")
  | { type: "grid"; cell: GridCell }; // one browser x screen size of the cross-browser grid changed state

/**
 * One cell of the cross-browser grid: one browser at one screen size, run in its own sandbox (its own machine-like
 * environment: container or microVM, own network, own egress proxy, own browser profile, own output folder).
 */
export interface GridCell {
  id: string;                     // "firefox-phone"
  browser: string; viewport: "desktop" | "tablet" | "phone"; width: number; height: number;
  status: "queued" | "starting" | "running" | "done" | "error" | "skipped";
  isolation?: "microvm" | "docker" | "local"; sandbox?: string; // the sandbox that ran it (removed afterwards)
  pages?: number; issues?: number; titles?: string[];          // issues found in this cell (first few titles)
  thumb?: string;                 // small capture of the first page (data: URL)
  shot?: string;                  // full capture, served from the run folder
  ms?: number; error?: string; version?: string;
}
