"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type TestSession } from "@/lib/api";
import { AppShell, PasswordGate, StateBadge, useMe } from "@/components/shell";
import { AuthPage } from "@/components/auth";
import { ChatPane } from "@/components/chat";
import { NetworkPane, ViewportPane } from "@/components/panes";
import { ApprovePrompt, useVisual } from "@/components/grid-view";
import { JiraPane } from "@/components/jira-pane";
import { useLive } from "@/components/live";
import { NewTest } from "@/components/new-test";
import { SiteCheck } from "@/components/site-check";
import { Icon, type IconName } from "@/components/icons";
import { Boundary, LoadError, errorInfo, type LoadErrorInfo } from "@/components/states";

/** Home: visitors see sign-in / sign-up; signed-in users get the workspace. */
export default function Home() {
  const me = useMe({ redirect: false });
  if (me.status === "signed-out") return <AuthPage initial="login" />;
  return <PasswordGate me={me.me} status={me.status} error={me.error} onRetry={me.reload}><Workspace me={me.me} /></PasswordGate>;
}

type Tab = "test" | "browser" | "network" | "report";
const RIGHT: [Tab, string, IconName][] = [["browser", "Live browser", "browser"], ["network", "Network", "network"], ["report", "Report", "report"]];
const FINAL = ["completed", "defect_detected", "failed"];

/**
 * The workspace. Without a session: the start page (website, permission, recent runs). With one: a header with the
 * site and its state, the test on the left (setup, the AI conversation, progress) and one of live browser / network /
 * report on the right. Below the large breakpoint the test is a tab too. Every pane stays mounted (the live stream
 * keeps running); hidden ones are only hidden. The report opens by itself when a run finishes.
 */
function Workspace({ me }: { me: ReturnType<typeof useMe>["me"] }) {
  const [session, setSession] = useState<TestSession>();
  const [preAuth, setPreAuth] = useState(false);
  const [sessionError, setSessionError] = useState<LoadErrorInfo>();
  const [tab, setTab] = useState<Tab>("test");
  const [right, setRight] = useState<Tab>("browser");

  const select = useCallback((s?: TestSession, authorized = false) => {
    setSession(s); setSessionError(undefined); setPreAuth(authorized);
    setRight(s && FINAL.includes(s.state) ? "report" : "browser"); setTab("test");
    const u = new URL(window.location.href);
    s ? u.searchParams.set("s", s.id) : u.searchParams.delete("s");
    window.history.replaceState(null, "", u);
  }, []);
  const openFromUrl = useCallback(() => {
    const id = new URLSearchParams(window.location.search).get("s");
    if (id && me) api<TestSession>(`/sessions/${id}`).then((s) => { setSession(s); setSessionError(undefined); if (FINAL.includes(s.state)) setRight("report"); }).catch((e) => setSessionError(errorInfo(e)));
  }, [me]);
  useEffect(() => { openFromUrl(); }, [openFromUrl]);
  const visual = useVisual(session?.run && session.state !== "running" ? session.id : null);
  const [review, setReview] = useState(0);
  const sidRef = useRef<string | undefined>(undefined); sidRef.current = session?.id;
  const refresh = useCallback(() => { const id = sidRef.current; if (id) api<TestSession>(`/sessions/${id}`).then((s) => { if (sidRef.current === s.id) setSession(s); }).catch(() => {}); }, []);
  const live = useLive(session, refresh); // state changes from the stream re-fetch the session (messages, run summary)
  // A run that finishes while you watch: show its report.
  const prevState = useRef(session?.state);
  useEffect(() => { if (session && prevState.current && !FINAL.includes(prevState.current) && FINAL.includes(session.state)) setRight("report"); prevState.current = session?.state; }, [session]);

  if (sessionError) return (
    <AppShell me={me} onWorkspaceChange={() => { select(undefined); window.location.reload(); }}>
      <div className="mx-auto w-full max-w-md px-6 py-16"><LoadError what="this test session" error={sessionError} onRetry={openFromUrl} /><button className="btn-ghost mx-auto mt-3 flex" onClick={() => select(undefined)}>Start a new test</button></div>
    </AppShell>
  );
  if (!session) return <AppShell me={me} onWorkspaceChange={() => window.location.reload()}><NewTest onSession={(s, ok) => select(s, ok)} /></AppShell>;

  const host = (() => { try { return new URL(session.target_url).host; } catch { return session.target_url; } })();
  // While the test is being set up, the form gets the wide column and the site check sits beside it.
  const inSetup = session.state === "clarifying";
  return (
    <AppShell me={me} fill onWorkspaceChange={() => { select(undefined); window.location.reload(); }}>
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-sunken text-subtle"><Icon name="globe" /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2"><span className="truncate font-mono text-[13.5px] font-medium text-fg">{host}</span><StateBadge state={session.state} verdict={session.run?.registry?.release?.verdict} /></div>
          <div className="truncate text-[12px] text-subtle">Test session {session.id}</div>
        </div>
        <a href={session.target_url} target="_blank" rel="noreferrer" className="btn-quiet hidden sm:inline-flex" title="Open the site in a new tab"><Icon name="external" />Open site</a>
        <button className="btn-ghost" onClick={() => select(undefined)}><Icon name="plus" />New test</button>
      </header>

      {/* Below lg: one pane at a time. */}
      {!inSetup && <div role="tablist" aria-label="Workspace panes" className="no-scrollbar flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-canvas px-3 py-2 lg:hidden">
        {([["test", "Test", "chat"], ...RIGHT] as [Tab, string, IconName][]).map(([t, label, icon]) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => { setTab(t); if (t !== "test") setRight(t); }} className="capsule"><Icon name={icon} />{label}</button>
        ))}
      </div>}

      <div className={`grid min-h-0 flex-1 grid-cols-1 ${inSetup ? "lg:grid-cols-[minmax(0,1fr)_340px]" : "lg:grid-cols-[minmax(360px,440px)_minmax(0,1fr)]"}`}>
        <div className={`${tab === "test" || inSetup ? "flex" : "hidden"} min-h-0 flex-col border-r border-line lg:flex`}>
          <Boundary what="the test"><ChatPane session={session} live={live} preAuthorized={preAuth} onSession={(s) => select(s, preAuth)} onNew={() => select(undefined)} /></Boundary>
        </div>
        {inSetup ? <div className="hidden min-h-0 flex-col lg:flex"><SiteCheck session={session} /></div> : (
        <div className={`${tab === "test" ? "hidden" : "flex"} min-h-0 min-w-0 flex-col bg-surface lg:flex`}>
          <div role="tablist" aria-label="Run details" className="hidden shrink-0 items-center gap-2 border-b border-line px-3 py-2 lg:flex">
            <div className="segmented">
              {RIGHT.map(([t, label, icon]) => <button key={t} role="tab" aria-selected={right === t} onClick={() => setRight(t)} className="capsule"><Icon name={icon} />{label}</button>)}
            </div>
          </div>
          {session.run && session.state !== "running" && <ApprovePrompt sid={session.id} v={visual} onReview={() => { setRight("browser"); setTab("browser"); setReview((n) => n + 1); }} />}
          <div className={`${right === "browser" ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}><Boundary what="the live browser"><ViewportPane session={session} live={live} visual={visual} review={review} /></Boundary></div>
          <div className={`${right === "network" ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}><Boundary what="the network inspector"><NetworkPane session={session} live={live} /></Boundary></div>
          <div className={`${right === "report" ? "flex" : "hidden"} min-h-0 flex-1 flex-col`}><Boundary what="the report"><JiraPane session={session} live={live} /></Boundary></div>
        </div>)}
      </div>
    </AppShell>
  );
}
