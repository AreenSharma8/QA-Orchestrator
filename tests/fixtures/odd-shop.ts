import http from "node:http";
import { SHOP_USER } from "./shop-site.ts";

/**
 * A shop whose names the fixed selectors do not know: "Enter" instead of Login (at /account/enter), "/shirts/blue"
 * instead of /product, "Put in basket", "Basket". The About page shows a visible error. No prices on the home page.
 */
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>
<header><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/account/enter">Enter</a> <a href="/basket">Basket</a></nav></header>
<main style="min-height:900px">${body}</main><footer><a href="/about">About us</a></footer></body></html>`;

export function startOddShop(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const html = (code: number, s: string) => { res.writeHead(code, { "content-type": "text/html" }); res.end(s); };
    const json = (code: number, o: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/") return html(200, page("Odd Shop", `<h1>New arrivals</h1><a href="/shirts/blue">Blue shirt</a>`));
    if (u.pathname === "/about") return html(200, page("About", `<h1>About</h1><div role="alert" style="padding:8px;border:1px solid #c00">Failed to load team members. Please try again.</div>`));
    if (u.pathname === "/account/enter") return html(200, page("Enter", `<form id=f><input type=email name=email><input type=password name=password><button type=submit>Continue</button></form>
      <script>f.onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:f.email.value,password:f.password.value})});if(r.ok)location.href='/account'}</script>`));
    if (u.pathname === "/account") return html(200, page("Account", "<h1>Your account</h1>"));
    if (u.pathname === "/shirts/blue") return html(200, page("Blue shirt", `<h1>Blue shirt</h1><button>S</button><button>M</button><button>L</button>
      <button onclick="localStorage.basket='1'">Put in basket</button><button>Place order</button>`));
    if (u.pathname === "/basket") return html(200, page("Basket", "<h1>Basket</h1><p>Blue shirt × 1</p><p>Total ₹500</p>"));
    if (u.pathname === "/api/login" && req.method === "POST") {
      let b = ""; for await (const c of req) b += c;
      const { email, password } = JSON.parse(b || "{}");
      return email === SHOP_USER.email && password === SHOP_USER.password ? json(200, { ok: true }) : json(401, { error: "Invalid credentials" });
    }
    html(404, page("Not found", "<h1>Not found</h1>"));
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, close: () => server.close() })));
}
