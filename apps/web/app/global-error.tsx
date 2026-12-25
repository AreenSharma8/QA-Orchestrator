"use client";
import { useEffect } from "react";

/**
 * Last-resort error boundary. Next's route-level error.tsx cannot catch an error thrown by the root layout or by
 * error.tsx itself; without a global-error boundary such an error blanks the whole page (a white screen). This renders
 * its own <html>/<body> (required for a global boundary) with a plain, self-contained message and a reload — no shared
 * component or style import that could fail in turn — so the app always shows something recoverable.
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { console.error("[ui] app crashed:", error); }, [error]);
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif", background: "#f6f7f9", color: "#1a1d21" }}>
        <main style={{ maxWidth: 520, margin: "12vh auto", padding: "0 24px", textAlign: "center" }}>
          <div style={{ fontSize: 40, lineHeight: 1 }}>⚠️</div>
          <h1 style={{ fontSize: 20, margin: "16px 0 8px" }}>Something went wrong</h1>
          <p style={{ fontSize: 14, color: "#5a6169", margin: "0 0 20px" }}>
            The page hit an unexpected error{error?.message ? `: ${error.message}` : ""}. Your work in the setup is kept; try again.
          </p>
          <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
            <button onClick={() => reset()} style={{ cursor: "pointer", border: "1px solid #c7ccd1", borderRadius: 8, background: "#fff", padding: "9px 16px", fontSize: 14, fontWeight: 600 }}>Try again</button>
            <button onClick={() => location.assign("/")} style={{ cursor: "pointer", border: "none", borderRadius: 8, background: "#4f46e5", color: "#fff", padding: "9px 16px", fontSize: 14, fontWeight: 600 }}>Go home</button>
          </div>
          {error?.digest && <p style={{ fontSize: 11, color: "#9aa0a6", marginTop: 18 }}>Reference: {error.digest}</p>}
        </main>
      </body>
    </html>
  );
}
