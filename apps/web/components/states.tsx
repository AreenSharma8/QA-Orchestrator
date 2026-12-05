"use client";
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, ApiError } from "@/lib/api";

/**
 * Every place that loads data shows one of three clear states: loading (skeleton), loaded (content or an empty
 * state with a next step), or failed (an error panel in that same place, with a retry). A failure in one section
 * never blanks the page: each section has its own state, and an error boundary catches rendering crashes.
 */
export type Loaded<T> = { data?: T; error?: LoadErrorInfo; loading: boolean; reload: () => void };
export interface LoadErrorInfo { status: number; message: string }

/** The status shown for a failed load: 404 when the thing is missing or the server could not be reached. */
export function errorInfo(e: unknown): LoadErrorInfo {
  if (e instanceof ApiError) return { status: e.status === 0 ? 404 : e.status, message: e.message };
  return { status: 404, message: (e as Error)?.message || "the server could not be reached" };
}

/** Loads `path` (null: wait) and keeps loading / data / error apart. */
export function useResource<T>(path: string | null): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: LoadErrorInfo; loading: boolean }>({ loading: !!path });
  const seq = useRef(0);
  const reload = useCallback(() => {
    if (!path) return;
    const n = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    api<T>(path).then((data) => { if (n === seq.current) setState({ data, loading: false }); }, (e) => { if (n === seq.current) setState({ error: errorInfo(e), loading: false }); });
  }, [path]);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return <div className="space-y-2.5" aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton h-9" style={{ width: `${100 - i * 9}%` }} />)}</div>;
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-xl border border-dashed border-line-strong bg-sunken/60 px-6 py-8 text-center">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-brand-soft text-brand-deep" aria-hidden>
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 10h12M10 4v12" /></svg>
      </div>
      <p className="font-bold text-fg">{title}</p>
      {children && <p className="mt-1 max-w-md text-sm text-muted">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** The in-place error: the status code large, what failed, and a retry. The rest of the page keeps working. */
export function LoadError({ what, error, onRetry, compact }: { what: string; error?: LoadErrorInfo; onRetry?: () => void; compact?: boolean }) {
  const status = error?.status ?? 404;
  return (
    <div role="alert" className={`flex flex-col items-center justify-center rounded-xl border border-red-100 bg-gradient-to-b from-white to-red-50/60 text-center ${compact ? "px-4 py-5" : "px-6 py-10"}`}>
      <p className={`display bg-gradient-to-b from-fg to-red-700 bg-clip-text text-transparent ${compact ? "text-3xl" : "text-5xl"}`}>{status}</p>
      <p className="mt-2 font-bold text-fg">{status === 404 ? `Couldn't find ${what}` : `Couldn't load ${what}`}</p>
      <p className="mt-1 max-w-md text-sm text-muted">{error?.message ? `${error.message.charAt(0).toUpperCase()}${error.message.slice(1).replace(/\.$/, "")}. ` : ""}The rest of the app still works.</p>
      {onRetry && <button className="btn-ghost mt-4" onClick={onRetry}>Try again</button>}
    </div>
  );
}

/** Catches a crash while rendering one section and shows the in-place error instead of a blank page. */
export class Boundary extends Component<{ what: string; children: ReactNode; compact?: boolean }, { error?: Error }> {
  state: { error?: Error } = {};
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.error(`[ui] ${this.props.what} failed to render:`, error); }
  render() {
    if (this.state.error) return <LoadError what={this.props.what} error={{ status: 404, message: this.state.error.message }} compact={this.props.compact} onRetry={() => this.setState({ error: undefined })} />;
    return this.props.children;
  }
}

/** Loaded data with the three states handled. */
export function Load<T>({ r, what, rows, empty, children }: { r: Loaded<T>; what: string; rows?: number; empty?: (d: T) => ReactNode | false; children: (d: T) => ReactNode }) {
  if (r.error) return <LoadError what={what} error={r.error} onRetry={r.reload} compact />;
  if (r.data === undefined) return <Skeleton rows={rows} />;
  const e = empty?.(r.data);
  return <>{e ? e : children(r.data)}</>;
}
