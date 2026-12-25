"use client";
import type { TestSession } from "@/lib/api";
import type { Live } from "@/components/live";

/**
 * The run's testing modules in their fixed order, live: waiting, running or done, each with its own numbers as they
 * come in (pages audited, endpoints checked, findings, grid cells…) and, for the running one, its latest step.
 */
export function ModuleProgress({ session, live, compact }: { session?: TestSession; live: Live; compact?: boolean }) {
  const plan = session?.intake?.plan as { modules?: string[]; apiSpec?: string } | undefined;
  const opts = (session?.intake?.questions ?? []).find((q) => q.id === "modules");
  const labels = new Map(opts && "options" in opts ? opts.options.map((o) => [o.value, o.label] as const) : []);
  const order = [...(opts && "options" in opts ? opts.options.map((o) => o.value) : []).filter((v) => plan?.modules?.includes(v)), ...(plan?.apiSpec ? ["extra"] : [])];
  if (!order.length && !Object.keys(live.modules).length) return null;
  const ids = order.length ? order : Object.values(live.modules).sort((a, b) => a.index - b.index).map((m) => m.module);
  // The latest step of each module: the steps between its "Module n of N" line and the next one.
  const lastStep = new Map<string, string>(); let cur: string | undefined;
  for (const s of live.steps) {
    const m = /^Module \d+ of \d+ · (.+)$/.exec(s.text);
    if (m) { cur = ids.find((id) => (live.modules[id]?.label ?? labels.get(id)) === m[1]); continue; }
    if (cur && !s.text.startsWith("AI is thinking")) lastStep.set(cur, s.text);
  }
  return (
    <section className="rounded-lg border border-line bg-surface" aria-label="Testing modules">
      <div className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 text-[11.5px] font-semibold">Testing modules
        <span className="font-normal text-subtle">{ids.filter((id) => live.modules[id]?.status === "done").length} of {ids.length} done{live.browserClosed ? " · browser closed" : ""}</span></div>
      <ol className="divide-y divide-line">
        {ids.map((id, i) => {
          const m = live.modules[id], state = m?.status ?? "waiting";
          return (
            <li key={id} className={`px-2.5 py-1.5 text-[11.5px] ${state === "running" ? "bg-blue-50/60" : ""}`}>
              <div className="flex items-center gap-2">
                <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[9px] font-bold ${state === "done" ? "bg-emerald-500 text-white" : state === "running" ? "animate-pulse bg-blue-500 text-white" : "bg-slate-200 text-slate-600"}`} aria-hidden>{state === "done" ? "✓" : i + 1}</span>
                <span className="font-medium text-fg">{m?.label ?? labels.get(id) ?? (id === "extra" ? "Additional inputs" : id)}</span>
                <span className={`ml-auto text-[10.5px] ${state === "done" ? "text-emerald-700" : state === "running" ? "text-blue-700" : "text-subtle"}`}>{state === "done" ? "Done" : state === "running" ? "Running" : "Waiting"}</span>
              </div>
              {m?.stats && Object.keys(m.stats).length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1 pl-6">{Object.entries(m.stats).map(([k, v]) => <span key={k} className="rounded-sm bg-sunken px-1.5 py-0.5 text-[10.5px] text-fg-2"><b className="font-semibold text-fg">{v}</b> {k}</span>)}</div>
              )}
              {!compact && state === "running" && lastStep.get(id) && <div className="mt-0.5 truncate pl-6 font-mono text-[10.5px] text-subtle" title={lastStep.get(id)}>{lastStep.get(id)}</div>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
