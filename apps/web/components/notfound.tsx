"use client";
import Link from "next/link";
import { Brand } from "@/components/shell";

/** The full-page 404 and error page: the code, what happened, and ways back. Used by not-found and error pages. */
export function NotFoundPage({ code = 404, title, detail, onRetry }: { code?: number; title: string; detail: string; onRetry?: () => void }) {
  return (
    <div className="min-h-dvh bg-canvas">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex h-14 max-w-[1120px] items-center px-4 sm:px-8"><Brand /></div>
      </header>
      <main className="mx-auto flex max-w-lg flex-col items-center px-6 pb-16 pt-20 text-center sm:pt-28">
        <p className="font-mono text-sm font-medium text-accent">{code}</p>
        <h1 className="mt-2 text-2xl sm:text-3xl">{title}</h1>
        <p className="mt-3 text-muted">{detail}</p>
        <div className="mt-8 flex flex-wrap justify-center gap-2">
          {onRetry && <button className="btn-primary" onClick={onRetry}>Try again</button>}
          <Link href="/" className={onRetry ? "btn-ghost" : "btn-primary"}>Start a new test</Link>
          <Link href="/history" className="btn-ghost">Run history</Link>
        </div>
      </main>
    </div>
  );
}
