"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type TestSession } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";
import { AuthPage } from "@/components/auth";
import { ChatPane } from "@/components/chat";
import { NetworkPane, ViewportPane } from "@/components/panes";
import { JiraPane } from "@/components/jira-pane";
import { useLive } from "@/components/live";
import { Boundary, LoadError, errorInfo, type LoadErrorInfo } from "@/components/states";

/** Home: visitors see sign-in / sign-up; signed-in users get the workspace. */
export default function Home() {
  const me = useMe({ redirect: false });
  if (me.status === "signed-out") return <AuthPage initial="login" />;
  return <PasswordGate me={me.me} status={me.status} error={me.error} onRetry={me.reload}><Workspace me={me.me} /></PasswordGate>;
}

type Tab = "chat" | "browser" | "network" | "report";
const TABS: [Tab, string][] = [["chat", "Chat"], ["browser", "Browser"], ["network", "Network"], ["report", "Bug report"]];

/**
 * Workspace layout by width:
 *   desktop (xl, 1280px+)  chat | live browser | network over bug report, all at once
 *   tablet  (md, 768px+)   chat beside one of browser / network / bug report (capsule tabs)
 *   phone                  one pane at a time (capsule tabs)
 * Every pane stays mounted (the live stream keeps running); hidden ones are only hidden.
 */
function Workspace({ me }: { me: ReturnType<typeof useMe>["me"] }) {
  const [session, setSession] = useState<TestSession>();
  const [sessionError, setSessionError] = useState<LoadErrorInfo>();
  const [tab, setTab] = useState<Tab>("chat");
  const right: Tab = tab === "chat" ? "browser" : tab; // what the tablet layout shows next to the chat

  const select = useCallback((s?: TestSession) => {
    setSession(s); setSessionError(undefined);
    const u = new URL(window.location.href);
    s ? u.searchParams.set("s", s.id) : u.searchParams.delete("s");
    window.history.replaceState(null, "", u);
  }, []);
  const openFromUrl = useCallback(() => {
    const id = new URLSearchParams(window.location.search).get("s");
    if (id && me) api<TestSession>(`/sessions/${id}`).then((s) => { setSession(s); setSessionError(undefined); }).catch((e) => setSessionError(errorInfo(e)));
  }, [me]);
  useEffect(() => { openFromUrl(); }, [openFromUrl]);
  const sidRef = useRef<string | undefined>(undefined); sidRef.current = session?.id;
  const refresh = useCallback(() => { const id = sidRef.current; if (id) api<TestSession>(`/sessions/${id}`).then((s) => { if (sidRef.current === s.id) setSession(s); }).catch(() => {}); }, []);
  const live = useLive(session, refresh); // state changes from the stream re-fetch the session (messages, run summary)

  const show = (t: Tab, tablet: boolean) => `${tab === t ? "flex" : "hidden"} ${tablet ? "md:flex" : right === t ? "md:flex" : "md:hidden"} xl:flex`;
  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <TopBar me={me} active={session ? { url: session.target_url, state: session.state } : undefined} onWorkspaceChange={() => { select(undefined); window.location.reload(); }} />
      <div role="tablist" aria-label="Workspace panes" className="no-scrollbar flex gap-1 overflow-x-auto border-b border-line bg-canvas px-3 py-2 xl:hidden">
        {TABS.map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`capsule ${t === "chat" ? "md:hidden" : ""} ${tab === "chat" && t === "browser" ? "md:bg-gradient-to-b md:from-white md:to-[#dcebff] md:text-[#0a2e6e] md:shadow-[inset_0_0_0_1px_rgb(31_124_245/0.35)]" : ""}`}>{label}</button>
        ))}
      </div>
      {sessionError ? (
        <div className="flex flex-1 items-center justify-center p-6"><div className="w-full max-w-md"><LoadError what="this test session" error={sessionError} onRetry={openFromUrl} /><button className="btn-ghost mx-auto mt-3 flex" onClick={() => select(undefined)}>Start a new session</button></div></div>
      ) : (
        <main className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(300px,2fr)_3fr] xl:grid-cols-12">
          <div className={`${show("chat", true)} min-h-0 flex-col xl:col-span-3`}><Boundary what="the chat"><ChatPane session={session} live={live} onSession={select} onNew={() => select(undefined)} /></Boundary></div>
          <div className={`${show("browser", false)} min-h-0 flex-col xl:col-span-5`}><Boundary what="the live browser"><ViewportPane session={session} live={live} /></Boundary></div>
          <div className={`${tab === "network" || tab === "report" ? "flex" : "hidden"} ${right === "network" || right === "report" ? "md:flex" : "md:hidden"} min-h-0 flex-col xl:col-span-4 xl:flex`}>
            <div className={`${tab === "report" ? "hidden" : "flex"} ${right === "report" ? "md:hidden" : "md:flex"} min-h-0 flex-1 flex-col xl:flex`}><Boundary what="the network inspector"><NetworkPane session={session} live={live} /></Boundary></div>
            <div className={`${tab === "network" ? "hidden" : "flex"} ${right === "network" ? "md:hidden" : "md:flex"} min-h-0 flex-1 flex-col xl:flex`}><Boundary what="the bug report"><JiraPane session={session} live={live} /></Boundary></div>
          </div>
        </main>
      )}
    </div>
  );
}
