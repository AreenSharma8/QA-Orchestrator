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

// ---- demo shop (public) ----
const products = [
  { _id: "64b7f0c2a1b2c3d4e5f60001", name: "Cotton Kurta", price: 799, sizes: ["S", "M", "L"] },
  { _id: "64b7f0c2a1b2c3d4e5f60002", name: "Silk Dupatta", price: 1299, sizes: ["Free"] },
  { _id: "64b7f0c2a1b2c3d4e5f60003", name: "Linen Saree", price: 2499, sizes: ["M", "L"] },
];
app.get("/api/products", (req, res) => res.json({ success: true, products }));
app.get("/api/products/:id", (req, res) => { const p = products.find((x) => x._id === req.params.id); p ? res.json({ success: true, product: p }) : res.status(404).json({ success: false }); });
app.get("/api/config", (req, res) => res.json({ shipping: 50, fixed: FIXED }));
const page = (f) => (req, res) => res.sendFile(fileURLToPath(new URL(`./public/${f}`, import.meta.url)));
app.get("/shop", page("shop.html"));
app.get("/product/:id", page("product.html"));
app.get("/cart", page("cart.html"));
app.get("/place-order", page("place-order.html"));
app.get("/orders", page("orders.html"));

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
const accounts = new Map(); // email -> { name, password }  (in memory; demo only)
app.post("/api/register", (req, res) => {
  const { name, email, password } = req.body ?? {};
  if (!name || !String(name).trim()) return res.status(400).json({ ok: false, message: "Name is required" });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email ?? "")) return res.status(400).json({ ok: false, message: "Enter a valid email" });
  if (!password || String(password).length < 8) return res.status(400).json({ ok: false, message: "Password must be at least 8 characters" });
  if (accounts.has(email)) return res.status(409).json({ ok: false, message: "User already exists" });
  accounts.set(email, { name, password }); res.json({ ok: true });
});
app.post("/api/login", (req, res) => {
  const { email, password } = req.body ?? {};
  const env = process.env.DEMO_LOGIN_EMAIL && email === process.env.DEMO_LOGIN_EMAIL && password === process.env.DEMO_LOGIN_PASSWORD;
  const reg = accounts.get(email)?.password === password;
  env || reg ? res.json({ ok: true }) : res.status(401).json({ ok: false, message: "Invalid credentials" });
});
const orders = new Map(); // email -> orders
app.post("/api/orders", (req, res) => { const u = req.get("x-user"); if (!u) return res.status(401).json({ ok: false }); const list = orders.get(u) ?? []; list.unshift({ items: req.body?.items ?? [], payment: req.body?.payment, status: "Order Placed" }); orders.set(u, list); res.json({ ok: true }); });
app.get("/api/orders", (req, res) => res.json({ ok: true, orders: orders.get(req.get("x-user") ?? "") ?? [] }));
app.post("/api/contact", (req, res) => res.json({ ok: true }));

app.listen(Number(process.env.PORT || 4010), () => console.log("demo-app listening", process.env.PORT || 4010));
