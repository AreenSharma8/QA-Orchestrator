"use client";
import { useCallback, useEffect, useState } from "react";

/**
 * The "report ready" dot on the PDF buttons: shown when a session's run has finished and its PDF has not been
 * downloaded in this browser yet; cleared on the first download. Kept per session in localStorage, and shared by
 * every button on the page (and other tabs) through a storage event.
 */
const KEY = (sessionId: string) => `qa:pdf-downloaded:${sessionId}`;
const EVENT = "qa:pdf-downloaded";

export function usePdfReady(sessionId: string | undefined, finished: boolean) {
  const [downloaded, setDownloaded] = useState(true);
  useEffect(() => {
    if (!sessionId) return;
    const read = () => setDownloaded(localStorage.getItem(KEY(sessionId)) === "1");
    read();
    const onStorage = (e: StorageEvent) => { if (!e.key || e.key === KEY(sessionId)) read(); };
    window.addEventListener("storage", onStorage);
    window.addEventListener(EVENT, read);
    return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(EVENT, read); };
  }, [sessionId]);
  /** Marks the PDF as downloaded (the dot goes away on every button). */
  const markDownloaded = useCallback(() => {
    if (!sessionId) return;
    localStorage.setItem(KEY(sessionId), "1");
    window.dispatchEvent(new Event(EVENT));
  }, [sessionId]);
  return { ready: !!sessionId && finished && !downloaded, markDownloaded };
}

/** Tailwind classes for the red dot, placed on a `relative` button. */
export const PDF_DOT = "absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-red-600 ring-2 ring-white";
