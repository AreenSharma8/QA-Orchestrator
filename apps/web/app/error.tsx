"use client";
import { useEffect } from "react";
import { NotFoundPage } from "@/components/notfound";

/** A page that failed to load or crashed: shown in its place, with a retry. Header navigation keeps working. */
export default function PageError({ error, retry, reset }: { error: Error & { digest?: string }; retry?: () => void; reset?: () => void }) {
  useEffect(() => { console.error("[ui] page failed:", error); }, [error]);
  return <NotFoundPage title="This page couldn't be loaded" detail={`${error.message ? `${error.message}. ` : ""}Try again, or go to another page.`} onRetry={retry ?? reset} />;
}
