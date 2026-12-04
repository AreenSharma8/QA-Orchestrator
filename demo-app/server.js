// Demo target with SEEDED BUGS. Set FIXED=1 to apply fixes (used for retest demo).
import Fastify from "fastify";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { legacyTotal } from "./src/legacy.js";

const FIXED = process.env.FIXED === "1";
const PUBLIC = fileURLToPath(new URL("./public", import.meta.url));
const app = Fastify();
// Like express.json(): JSON bodies are parsed (an empty one is {}), any other body is read and ignored.
app.removeContentTypeParser("application/json");
app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => { try { done(null, body.trim() ? JSON.parse(body) : {}); } catch (e) { e.statusCode = 400; done(e); } });
app.removeContentTypeParser("text/plain");
app.addContentTypeParser("*", { parseAs: "buffer" }, (req, body, done) => done(null, undefined));

app.addHook("onRequest", async (req, reply) => {
  if (FIXED) {
    reply.header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'");
    reply.header("X-Frame-Options", "DENY");
    reply.header("X-Content-Type-Options", "nosniff");
  } else {
    reply.header("X-Powered-By", "Express/4.0 demo"); // BUG: info leak, no security headers
  }
});

// Static files from ./public (no dotfiles, nothing outside the folder).
const TYPES = { ".html": "text/html; charset=UTF-8", ".js": "text/javascript; charset=UTF-8", ".css": "text/css; charset=UTF-8", ".json": "application/json; charset=UTF-8", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const send = (reply, rel) => {
  const f = path.join(PUBLIC, rel);
  if (!f.startsWith(PUBLIC + path.sep) || rel.split("/").some((p) => p.startsWith(".")) || !fs.statSync(f, { throwIfNoEntry: false })?.isFile()) return false;
  reply.type(TYPES[path.extname(f)] ?? "application/octet-stream").send(fs.createReadStream(f));
  return true;
};
/** The same 404 page Express sent (its own strict CSP and nosniff, replacing the headers above). */
const notFound = (req, reply) => {
  const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  reply.code(404).header("Content-Security-Policy", "default-src 'none'").header("X-Content-Type-Options", "nosniff").type("text/html; charset=utf-8")
    .send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Error</title>
</head>
<body>
<pre>Cannot ${req.method} ${esc(req.url)}</pre>
</body>
</html>
`);
};
app.setNotFoundHandler(async (req, reply) => { notFound(req, reply); return reply; });
const page = (f) => async (req, reply) => { send(reply, f); return reply; };

app.get("/", async (req, reply) => {
  // BUG(security): session cookie without HttpOnly/Secure unless fixed
  reply.header("Set-Cookie", FIXED ? "sid=abc123; Path=/; HttpOnly; SameSite=Lax" : "sid=abc123; Path=/");
  send(reply, "index.html");
  return reply;
});
app.get("/*", async (req, reply) => {
  if (!send(reply, decodeURIComponent(req.params["*"]))) notFound(req, reply);
  return reply;
});

app.get("/api/health", async () => ({ status: "ok" }));

// ---- demo shop (public) ----
const products = [
  { _id: "64b7f0c2a1b2c3d4e5f60001", name: "Cotton Kurta", price: 799, sizes: ["S", "M", "L"] },
  { _id: "64b7f0c2a1b2c3d4e5f60002", name: "Silk Dupatta", price: 1299, sizes: ["Free"] },
  { _id: "64b7f0c2a1b2c3d4e5f60003", name: "Linen Saree", price: 2499, sizes: ["M", "L"] },
];
app.get("/api/products", async () => ({ success: true, products }));
app.get("/api/products/:id", async (req, reply) => { const p = products.find((x) => x._id === req.params.id); return p ? { success: true, product: p } : reply.code(404).send({ success: false }); });
app.get("/api/config", async () => ({ shipping: 50, fixed: FIXED }));
app.get("/shop", page("shop.html"));
app.get("/product/:id", page("product.html"));
app.get("/cart", page("cart.html"));
app.get("/place-order", page("place-order.html"));
app.get("/orders", page("orders.html"));

const users = [{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }, { id: 3, name: "Grace" }];
app.get("/api/users", async () => users);
app.get("/api/users/:id", async (req, reply) => {
  const u = users.find((x) => x.id === Number(req.params.id));
  if (!u) return reply.code(404).send({ error: "not found" });
  if (!FIXED && u.id === 3) {
    // BUG(reliability): unhandled server error for user 3
    return reply.code(500).send({ error: "TypeError: Cannot read properties of undefined (reading 'profile') at users.js:42:13" });
  }
  return u;
});

app.get("/api/orders/1", async () => {
  const items = [{ sku: "A", price: 10, qty: 2 }, { sku: "B", price: 5, qty: 1 }];
  const total = FIXED ? items.reduce((s, i) => s + i.price * i.qty, 0) : legacyTotal(items); // BUG(functionality): wrong total
  return { id: 1, items, total };
});

// Local test login: accepts the QA test account supplied via env (never hardcoded here).
const accounts = new Map(); // email -> { name, password }  (in memory; demo only)
app.post("/api/register", async (req, reply) => {
  const { name, email, password } = req.body ?? {};
  if (!name || !String(name).trim()) return reply.code(400).send({ ok: false, message: "Name is required" });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email ?? "")) return reply.code(400).send({ ok: false, message: "Enter a valid email" });
  if (!password || String(password).length < 8) return reply.code(400).send({ ok: false, message: "Password must be at least 8 characters" });
  if (accounts.has(email)) return reply.code(409).send({ ok: false, message: "User already exists" });
  accounts.set(email, { name, password }); return { ok: true };
});
app.post("/api/login", async (req, reply) => {
  const { email, password } = req.body ?? {};
  const env = process.env.DEMO_LOGIN_EMAIL && email === process.env.DEMO_LOGIN_EMAIL && password === process.env.DEMO_LOGIN_PASSWORD;
  const reg = accounts.get(email)?.password === password;
  return env || reg ? { ok: true } : reply.code(401).send({ ok: false, message: "Invalid credentials" });
});
const orders = new Map(); // email -> orders
app.post("/api/orders", async (req, reply) => { const u = req.headers["x-user"]; if (!u) return reply.code(401).send({ ok: false }); const list = orders.get(u) ?? []; list.unshift({ items: req.body?.items ?? [], payment: req.body?.payment, status: "Order Placed" }); orders.set(u, list); return { ok: true }; });
app.get("/api/orders", async (req) => ({ ok: true, orders: orders.get(req.headers["x-user"] ?? "") ?? [] }));
app.post("/api/contact", async () => ({ ok: true }));

const port = Number(process.env.PORT || 4010);
await app.listen({ port, host: "::" });
console.log("demo-app listening", port);
