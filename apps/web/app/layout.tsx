import "./globals.css";
import "@xyflow/react/dist/style.css";
import type { Metadata, Viewport } from "next";
import { Archivo, JetBrains_Mono, Space_Grotesk } from "next/font/google";

// Archivo (with its width axis) for headings, Space Grotesk for text, JetBrains Mono for labels, ids and numbers.
const archivo = Archivo({ subsets: ["latin"], axes: ["wdth"], variable: "--font-archivo", display: "swap" });
const space = Space_Grotesk({ subsets: ["latin"], variable: "--font-space", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains", display: "swap" });

export const metadata: Metadata = { title: "QA Orchestrator", description: "Evidence-first QA for websites you are authorized to test: every flow tested, every defect proven." };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#f6f8f2" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${archivo.variable} ${space.variable} ${mono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
