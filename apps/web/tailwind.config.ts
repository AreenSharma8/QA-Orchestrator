import type { Config } from "tailwindcss";
export default {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: { slate: { 950: "#0B1120" }, ink: "#0F172A", panel: "#1E293B", line: "#334155", brand: "#2563EB", crimson: "#EF4444" },
      fontFamily: {
        sans: ["Inter", "Geist", "ui-sans-serif", "system-ui", "Segoe UI", "sans-serif"],
        mono: ["JetBrains Mono", "Fira Code", "ui-monospace", "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
} satisfies Config;
