// Demo target with SEEDED BUGS. Set FIXED=1 to apply fixes (used for retest demo).
import express from "express";
import { fileURLToPath } from "node:url";
import { legacyTotal } from "./src/legacy.js";

const FIXED = process.env.FIXED === "1";
const app = express();
app.disable("x-powered-by");
app.use(express.json());

app.use((req, res, next) => {
  if (FIXED) {
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
  } else {
    res.setHeader("X-Powered-By", "Express/4.0 demo"); // BUG: info leak, no security headers
  }
  next();
});

app.get("/", (req, res, next) => {
  // BUG(security): session cookie without HttpOnly/Secure unless fixed
  res.append("Set-Cookie", FIXED ? "sid=abc123; Path=/; HttpOnly; SameSite=Lax" : "sid=abc123; Path=/");
  next();
});
app.use(express.static(fileURLToPath(new URL("./public", import.meta.url)), { index: "index.html" }));

app.get("/api/health", (req, res) => res.json({ status: "ok" }));

const users = [{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }, { id: 3, name: "Grace" }];
app.get("/api/users", (req, res) => res.json(users));
app.get("/api/users/:id", (req, res) => {
  const u = users.find((x) => x.id === Number(req.params.id));
  if (!u) return res.status(404).json({ error: "not found" });
  if (!FIXED && u.id === 3) {
    // BUG(reliability): unhandled server error for user 3
    return res.status(500).json({ error: "TypeError: Cannot read properties of undefined (reading 'profile') at users.js:42:13" });
  }
  res.json(u);
});

app.get("/api/orders/1", (req, res) => {
  const items = [{ sku: "A", price: 10, qty: 2 }, { sku: "B", price: 5, qty: 1 }];
  const total = FIXED ? items.reduce((s, i) => s + i.price * i.qty, 0) : legacyTotal(items); // BUG(functionality): wrong total
  res.json({ id: 1, items, total });
});

// Local test login: accepts the QA test account supplied via env (never hardcoded here).
app.post("/api/login", (req, res) => {
  const ok = process.env.DEMO_LOGIN_EMAIL && req.body?.email === process.env.DEMO_LOGIN_EMAIL && req.body?.password === process.env.DEMO_LOGIN_PASSWORD;
  ok ? res.json({ ok: true }) : res.status(401).json({ ok: false });
});
app.post("/api/contact", (req, res) => res.json({ ok: true }));

app.listen(Number(process.env.PORT || 4010), () => console.log("demo-app listening", process.env.PORT || 4010));
