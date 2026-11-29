import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "AI QA Orchestrator", description: "Conversational, evidence-first QA for websites you are authorized to test." };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
