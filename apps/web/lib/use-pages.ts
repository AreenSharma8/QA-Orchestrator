"use client";
import { useCallback, useRef, useState } from "react";
import { api, type Page } from "@/lib/api";
import { errorInfo, type LoadErrorInfo } from "@/components/states";

/** A long list loaded page by page: `load` starts again from the newest, `more` adds the next page. */
export function usePages<T>(path: string, size = 50) {
  const [rows, setRows] = useState<T[]>(), [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<LoadErrorInfo>(), [busy, setBusy] = useState(false), [moreError, setMoreError] = useState("");
  const seq = useRef(0);
  const load = useCallback(async (keep = false) => {
    const n = ++seq.current; setError(undefined); setMoreError(""); setBusy(false); if (!keep) setRows(undefined);
    try { const p = await api<Page<T>>(`${path}?limit=${size}`); if (n === seq.current) { setRows(p.items); setNext(p.next); } }
    catch (e) { if (n === seq.current && !keep) setError(errorInfo(e)); }
  }, [path, size]);
  const more = useCallback(async () => {
    if (!next || busy) return;
    const n = seq.current; setBusy(true); setMoreError("");
    try { const p = await api<Page<T>>(`${path}?limit=${size}&cursor=${encodeURIComponent(next)}`); if (n === seq.current) { setRows((r) => [...(r ?? []), ...p.items]); setNext(p.next); } }
    catch (e) { if (n === seq.current) setMoreError((e as Error).message); }
    finally { if (n === seq.current) setBusy(false); }
  }, [path, size, next, busy]);
  return { rows, hasMore: !!next, error, load, more, busy, moreError };
}
