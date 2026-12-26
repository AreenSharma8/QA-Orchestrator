/** API calls are proxied to the orchestrator so the session cookie stays first-party. */
const backend = process.env.QA_BACKEND_URL ?? "http://127.0.0.1:8080";
/** What pages may load. Next.js puts its start-up data in inline scripts; "unsafe-eval" and ws: are for the dev server only. */
const dev = process.env.NODE_ENV !== "production";
const csp = [
  "default-src 'self'", `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`, "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", `connect-src 'self'${dev ? " ws: wss:" : ""}`, "worker-src 'self' blob:",
  "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");
export default {
  reactStrictMode: true,
  ...(process.env.QA_WEB_STANDALONE === "1" ? { output: "standalone", outputFileTracingRoot: new URL("../..", import.meta.url).pathname } : {}), // docker/Dockerfile.web
  distDir: process.env.QA_WEB_DIST_DIR ?? ".next", // a second dev server (e.g. a UI check against a test API) needs its own build folder
  poweredByHeader: false,
  // AI analysis and Jira pushes can take longer than the default 30 s proxy timeout on a local model.
  experimental: { proxyTimeout: 300_000 },
  async rewrites() { return [{ source: "/api/:path*", destination: `${backend}/api/:path*` }]; },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "Content-Security-Policy", value: csp },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
    ] }];
  },
};
