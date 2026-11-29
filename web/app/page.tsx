"use client";
import { useCallback, useEffect, useState } from "react";
import { api, type TestSession } from "@/lib/api";
import { PasswordGate, TopBar, useMe } from "@/components/shell";
import { ChatPane } from "@/components/chat";
import { JiraPane, NetworkPane, ViewportPane } from "@/components/panes";

/** 3-pane workspace: chat intake (25%), live viewport (42%), network + Jira draft (33%). */
export default function Workspace() {
  const { me } = useMe();
  const [session, setSession] = useState<TestSession>();

  const select = useCallback((s?: TestSession) => {
    setSession(s);
    const u = new URL(window.location.href);
    s ? u.searchParams.set("s", s.id) : u.searchParams.delete("s");
    window.history.replaceState(null, "", u);
  }, []);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("s");
    if (id && me) api<TestSession>(`/sessions/${id}`).then(setSession).catch(() => select(undefined));
  }, [me, select]);
  // Poll while a run is in flight (the live stream replaces this when the worker lands).
  useEffect(() => {
    if (!session || !["queued", "running"].includes(session.state)) return;
    const t = setInterval(() => api<TestSession>(`/sessions/${session.id}`).then(setSession).catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [session]);

  return (
    <PasswordGate me={me}>
      <div className="flex h-screen min-w-[1280px] flex-col overflow-hidden">
        <TopBar me={me} active={session ? { url: session.target_url, state: session.state } : undefined} onWorkspaceChange={() => { select(undefined); window.location.reload(); }} />
        <main className="grid min-h-0 flex-1 grid-cols-12">
          <div className="col-span-3 flex min-h-0 flex-col"><ChatPane session={session} onSession={select} onNew={() => select(undefined)} /></div>
          <div className="col-span-5 flex min-h-0 flex-col"><ViewportPane session={session} /></div>
          <div className="col-span-4 flex min-h-0 flex-col"><NetworkPane /><JiraPane /></div>
        </main>
      </div>
    </PasswordGate>
  );
}
