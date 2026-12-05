"use client";
import Link from "next/link";
import { Brand, CapsuleNav } from "@/components/shell";

/** The full-page 404: glass header with the main capsules, the code, and ways back. Used by not-found and error pages. */
export function NotFoundPage({ code = 404, title, detail, onRetry }: { code?: number; title: string; detail: string; onRetry?: () => void }) {
  return (
    <div className="relative min-h-dvh overflow-x-hidden bg-canvas">
      <div aria-hidden className="bg-grid pointer-events-none absolute inset-0" />
      <header className="glass sticky top-0 z-30">
        <div className="mx-auto flex h-14 max-w-[1180px] items-center justify-between gap-3 px-4 sm:px-6"><Brand /><CapsuleNav className="hidden md:flex" /></div>
      </header>
      <main className="relative mx-auto flex max-w-xl flex-col items-center px-6 pb-16 pt-20 text-center sm:pt-28">
        <p className="display bg-gradient-to-b from-fg to-brand-deep bg-clip-text text-[96px] leading-none text-transparent sm:text-[140px]">{code}</p>
        <h1 className="mt-4 text-2xl sm:text-3xl">{title}</h1>
        <p className="mt-3 text-muted">{detail}</p>
        <div className="mt-8 flex flex-wrap justify-center gap-2">
          {onRetry && <button className="btn-primary" onClick={onRetry}>Try again</button>}
          <Link href="/" className={onRetry ? "btn-ghost" : "btn-primary"}>Go to the workspace</Link>
          <Link href="/history" className="btn-ghost">Run history</Link>
        </div>
      </main>
    </div>
  );
}
