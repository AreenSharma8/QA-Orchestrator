import type { Browser, BrowserContext, CDPSession, ElementHandle, Page, Response } from "playwright";
import type { Defect, NetEntry } from "@qa/data/bus.ts";
import type { SiteCoverageGraph } from "@qa/core/coverage-graph.ts";
import type { ConsoleMsg } from "@qa/core/evidence.ts";
import type { InteractionEvent } from "@qa/core/latency-rules.ts";
import type { ModuleChecks, ModuleId } from "@qa/core/modules.ts";
import type { Rotation } from "@qa/core/page-rotation.ts";
import type { AgentContext, AgentReport } from "./agent.ts";
import type { RunInput, RunSummary, RunTiming } from "./live-types.ts";
import type { RunSandbox } from "./isolation/run-browser.ts";
import type { RepoResult } from "./repo-check.ts";
import type { UiPage } from "./uireview.ts";
import type { SecResult, ZapResult } from "./websec.ts";

/**
 * What the parts of a live run share. live-run.ts owns it and hands each part only the members that part uses
 * (Pick<LiveState, …>); values that change during the run are read and written through it, so every part sees the
 * current one.
 */
export interface LiveState {
  inp: RunInput; target: URL; startedAt: string; t0: number;
  step: (text: string, status?: "info" | "pass" | "fail" | "warn") => void;
  defect: (d: Omit<Defect, "id" | "at" | "url"> & { url?: string }, shot?: boolean, target?: ElementHandle | null) => Promise<void>;
  stage: (name?: string) => void; sideStage: (name: string, t: number) => void; moduleStat: (id: string, stats: Record<string, string | number>) => void;
  phase: (p: "plan" | "act" | "verify" | "report") => void;
  checkpoint: () => Promise<void>; extendRun: (until: number) => void;
  open: (url: string, label: string) => Promise<Pick<Response, "status"> | null>;
  loginFormMissing: (aiTried: boolean) => Promise<void>;

  /** The sandbox the browser runs in; undefined when it runs on this computer. */ sandbox: RunSandbox | undefined;
  browser: Browser; context: BrowserContext | undefined; page: Page | undefined; cdp: CDPSession; channel: string | undefined; browserVersion: string; harTmp: string;
  secrets: string[]; typedSecret: boolean; allowPrivate: boolean; onSite: (u: string) => boolean; backend: () => string[];
  modulesSel: Set<ModuleId>; chk: ModuleChecks; moduleOrder: string[]; moduleLabel: (id: string) => string; modulesDone: Set<string>;

  net: NetEntry[]; reqId: number; pages: Set<string>; defects: Defect[]; steps: RunSummary["steps"]; consoleMsgs: ConsoleMsg[]; uiPages: UiPage[];
  interactions: InteractionEvent[]; coverage: SiteCoverageGraph; stages: RunTiming["stages"]; warmUpMs: number | undefined; appBuild: string;
  sitePages: Set<string>; changedPages: Set<string>; rotations: Rotation[]; ledgerPath: string; perfPlan: { urls: string[]; storageState?: unknown } | undefined;
  repoEarly: Promise<RepoResult> | undefined; zapEarly: Promise<ZapResult> | undefined; zapStop: AbortController; sec: SecResult | undefined;

  model: string | undefined; agent: AgentReport | undefined; actx: AgentContext; followed: number; questPlanning: Promise<void> | undefined; ideas: Promise<void> | undefined; unfollowed: string[];
  login: RunSummary["login"]; loginGap: boolean; journeyGap: boolean; exploreSignedIn: boolean;
}
