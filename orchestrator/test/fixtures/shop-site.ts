import http from "node:http";

/** Small shop used by the live-run tests: a broken API (500), a broken image, a console error, a JS login and a cart. */
export const SHOP_USER = { email: "shopper@example.test", password: "Shop-Pass-4242" };
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>
<header><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/shop">Shop</a> <a href="/login">Login</a> <a href="/cart">Cart</a></nav></header>
<main style="min-height:1600px">${body}</main><footer><a href="/about">About us</a></footer></body></html>`;

export function startShop(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const html = (code: number, s: string) => { res.writeHead(code, { "content-type": "text/html" }); res.end(s); };
    const json = (code: number, o: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/") return html(200, page("Test Shop", `<h1>Welcome</h1><img src="/missing.png" alt="hero"><a href="/product/1">Blue shirt</a>
      <script>fetch('/api/products').then(r=>r.json()); fetch('/api/session').then(r=>r.json()); fetch('/api/broken'); console.error('boom: widget failed');</script>`));
    if (u.pathname === "/about") return html(200, page("About", "<h1>About</h1>"));
    if (u.pathname === "/shop") return html(200, page("Shop", '<a href="/product/1">Blue shirt</a>'));
    if (u.pathname === "/product/1") return html(200, page("Blue shirt", `<h1>Blue shirt</h1><button>S</button><button>M</button><button>L</button>
      <button onclick="localStorage.cart='1'">Add to cart</button><button>Place order</button>`));
    if (u.pathname === "/cart") return html(200, page("Cart", "<h1>Cart</h1><p>Blue shirt × 1</p><p>Total ₹500</p>"));
    if (u.pathname === "/login") return html(200, page("Login", `<form id=f><input type=email name=email><input type=password name=password><button type=submit>Log in</button></form><p id=err></p>
      <script>f.onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:f.email.value,password:f.password.value})});
      if(r.ok){location.href='/account'}else{err.textContent='Invalid credentials'}}</script>`));
    if (u.pathname === "/account") return html(200, page("Account", "<h1>My account</h1>"));
    if (u.pathname === "/api/products") return json(200, [{ id: 1, name: "Blue shirt", price: 500 }]);
    if (u.pathname === "/api/session") return json(200, { token: "tok.en.value", refreshToken: "refresh-xyz-123", user: null });
    if (u.pathname === "/api/broken") return json(500, { error: "db down", code: 500 });
    if (u.pathname === "/api/login" && req.method === "POST") {
      let b = ""; for await (const c of req) b += c;
      const { email, password } = JSON.parse(b || "{}");
      return email === SHOP_USER.email && password === SHOP_USER.password ? json(200, { token: "tok.en.value", user: { email } }) : json(401, { error: "Invalid credentials" });
    }
    html(404, page("Not found", "<h1>404</h1>"));
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, close: () => server.close() })));
}
