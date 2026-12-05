/** API calls are proxied to the orchestrator so the session cookie stays first-party. */
const backend = process.env.QA_BACKEND_URL ?? "http://127.0.0.1:8080";
export default {
  reactStrictMode: true,
  distDir: process.env.QA_WEB_DIST_DIR ?? ".next", // a second dev server (e.g. a UI check against a test API) needs its own build folder
  poweredByHeader: false,
  // AI analysis and Jira pushes can take longer than the default 30 s proxy timeout on a local model.
  experimental: { proxyTimeout: 300_000 },
  async rewrites() { return [{ source: "/api/:path*", destination: `${backend}/api/:path*` }]; },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
    ] }];
  },
};
