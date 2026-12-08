import type { Page } from "playwright";

/**
 * The manager of a run's parallel work (WICE section 7): one priority queue, up to N worker lanes, each with its own
 * browser page and context so cookies, sign-in and form state never mix. Tasks can add tasks while they run (a page
 * that was just inspected queues its tests at once, while discovery goes on: no waiting for the whole site map).
 *
 * Limits: lanes (concurrent browsers), the total number of tasks a run may start, and a deadline. A task not started
 * before the deadline is reported as deferred (never as passed). A lane never waits on other work while holding its
 * browser: tasks are independent, and follow-up work is queued, not awaited.
 *
 * Lane 0 is the run's own page (signed in, streamed live). Lanes 1..N-1 are opened on demand by `openLane` (the caller
 * creates them with the same scope blocking and the signed-in state). Without `openLane` the manager runs one lane.
 */
export type TaskKind = "inspect" | "light" | "test" | "verify" | "goal";
export interface Task {
  id: string; kind: TaskKind; label: string;
  /** Higher runs first (see priorityOf in plan.ts). */
  priority: number;
  /** Only on lane 0 (the run's own page), e.g. work that must stay in the live view or changes the account. */
  mainOnly?: boolean;
  run: (page: Page, lane: number) => Promise<void>;
}
export interface LaneInfo { lane: number; state: "idle" | "busy" | "closed"; task?: string; kind?: TaskKind; since?: number; done: number; failed: number }
export interface ManagerStats { queued: number; started: number; done: number; failed: number; deferred: number; lanes: LaneInfo[] }

export class Manager {
  private queue: Task[] = [];
  private lanes: { page?: Page; info: LaneInfo; close?: () => Promise<void> }[] = [];
  private started = 0; private done = 0; private failed = 0;
  private seen = new Set<string>();
  readonly deferred: Task[] = [];
  private wake?: () => void;
  private stopped = false;

  constructor(private o: {
    main: Page; lanes: number; deadline: number; maxTasks?: number;
    openLane?: () => Promise<{ page: Page; close: () => Promise<void> }>;
    say?: (l: string) => void; onChange?: (s: ManagerStats) => void; isStopped?: () => boolean;
  }) {
    const n = Math.max(1, o.openLane ? o.lanes : 1);
    for (let i = 0; i < n; i++) this.lanes.push({ page: i === 0 ? o.main : undefined, info: { lane: i, state: "idle", done: 0, failed: 0 } });
  }

  /** Adds a task (a second task with the same id is ignored: deduplication). */
  submit(t: Task): boolean {
    if (this.seen.has(t.id)) return false;
    this.seen.add(t.id);
    if (this.o.maxTasks !== undefined && this.started + this.queue.length >= this.o.maxTasks) { this.deferred.push(t); this.changed(); return false; }
    // Keep the queue ordered by priority (stable: equal priorities keep their order).
    const i = this.queue.findIndex((x) => x.priority < t.priority);
    if (i < 0) this.queue.push(t); else this.queue.splice(i, 0, t);
    this.changed(); this.wake?.();
    return true;
  }

  stats(): ManagerStats { return { queued: this.queue.length, started: this.started, done: this.done, failed: this.failed, deferred: this.deferred.length, lanes: this.lanes.map((l) => ({ ...l.info })) }; }
  private changed() { try { this.o.onChange?.(this.stats()); } catch { /* a progress callback never stops the work */ } }

  private next(lane: number): Task | undefined {
    const i = this.queue.findIndex((t) => !t.mainOnly || lane === 0);
    return i < 0 ? undefined : this.queue.splice(i, 1)[0];
  }

  /** Runs until the queue is empty and every lane is idle (tasks may add tasks), or the deadline / a stop. */
  async drain(): Promise<ManagerStats> {
    const busy = () => this.lanes.some((l) => l.info.state === "busy");
    const work = async (idx: number) => {
      const lane = this.lanes[idx];
      for (;;) {
        if (this.stopped || this.o.isStopped?.() || Date.now() >= this.o.deadline) return;
        const t = this.next(idx);
        if (!t) {
          if (!busy() && !this.queue.length) return;
          await new Promise<void>((r) => { this.wake = r; setTimeout(r, 250); });
          continue;
        }
        if (!lane.page) {
          try { const l = await this.o.openLane!(); lane.page = l.page; lane.close = l.close; }
          catch (e) { this.o.say?.(`manager: lane ${idx} could not open a browser (${(e as Error).message.split("\n")[0]}); it stops`); this.queue.unshift(t); lane.info.state = "closed"; this.changed(); return; }
        }
        lane.info.state = "busy"; lane.info.task = t.label; lane.info.kind = t.kind; lane.info.since = Date.now(); this.started++; this.changed();
        try { await t.run(lane.page, idx); lane.info.done++; this.done++; }
        catch (e) { lane.info.failed++; this.failed++; this.o.say?.(`manager: "${t.label}" failed on lane ${idx}: ${(e as Error).message.split("\n")[0].slice(0, 160)}`); }
        finally { lane.info.state = "idle"; lane.info.task = undefined; lane.info.kind = undefined; lane.info.since = undefined; this.changed(); this.wake?.(); }
      }
    };
    await Promise.all(this.lanes.map((_, i) => work(i)));
    // Whatever is still queued did not start in time: deferred, reported as such.
    this.deferred.push(...this.queue.splice(0));
    this.changed();
    return this.stats();
  }

  /** Closes the extra lanes' browsers (lane 0 belongs to the run). */
  async close() {
    this.stopped = true;
    for (const l of this.lanes.slice(1)) { await l.close?.().catch(() => {}); l.info.state = "closed"; }
    this.changed();
  }
}
