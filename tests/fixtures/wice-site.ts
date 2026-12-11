import http from "node:http";

/**
 * A generated site for WICE tests and benchmarks: `pages` pages in total (home, catalogue, about, contact, account,
 * docs articles and product pages from one template), a shared header and footer, a sitemap.xml, a catalogue whose
 * last cards load only when scrolled into view, sign-up / login with a cookie session, and seeded bugs:
 *   - a footer link to a page that answers HTTP 500 (/status)           objective
 *   - a footer link to a missing page (/old-terms → 404)                objective
 *   - an image without alt text and a field without a label (axe)      objective
 *   - the account page loses the mobile number on save                  objective
 *   - /flaky answers 500 the first two times it is opened               not reproducible
 * `fixed: true` serves the same site without the seeded bugs (a regression test must pass there).
 */
export interface WiceSite { url: string; close: () => void; settings: { fixed: boolean; slowMs: number; headline: string; /** A new bug for the modified-site benchmark: a gift-card page that answers 503. */ regression?: boolean }; hits: Map<string, number> }

export function startWiceSite(o: { pages?: number } = {}): Promise<WiceSite> {
  const total = Math.max(12, o.pages ?? 30);
  const fixedPages = ["/", "/catalog", "/about", "/contact", "/account", "/login", "/status", "/flaky"];
  const docs = Math.max(2, Math.floor((total - fixedPages.length) / 3));
  const products = Math.max(4, total - fixedPages.length - docs);
  const settings: WiceSite["settings"] = { fixed: false, slowMs: 0, headline: "Welcome to Shopwise", regression: false };
  const hits = new Map<string, number>(), users = new Map<string, { password: string; name: string; phone?: string; address?: string }>(), sessions = new Map<string, string>();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x"), p = u.pathname.replace(/\/+$/, "") || "/";
    hits.set(p, (hits.get(p) ?? 0) + 1);
    let body = ""; for await (const c of req) body += c;
    const sid = /(?:^|;\s*)ws=([a-z0-9]+)/.exec(req.headers.cookie ?? "")?.[1], user = sid ? sessions.get(sid) : undefined;
    const send = (code: number, html: string, headers: Record<string, string> = {}) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(html); };
    const json = (o2: unknown, code = 200, headers: Record<string, string> = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(o2)); };
    if (settings.slowMs) await new Promise((r) => setTimeout(r, settings.slowMs));
    const header = `<header><nav><a href="/">Home</a> <a href="/catalog">Catalogue</a> <a href="/about">About</a> <a href="/contact">Contact</a> <a href="/account">Account</a> <a href="/docs/1">Docs</a></nav></header>`;
    const footer = `<footer><h4>Quick Links</h4><a href="/">Home</a> <a href="/catalog">Catalogue</a> <a href="/docs/1">Docs</a>
      <h4>Help</h4><a href="/status">Service status</a> <a href="${settings.fixed ? "/about" : "/old-terms"}">Terms</a> <a href="/flaky">Flaky page</a>${settings.regression ? ` <a href="/gift-cards">Gift cards</a>` : ""}
      <h4>Get in touch</h4><a href="tel:+919876543210">+91 98765 43210</a> <a href="mailto:help@shopwise.test">help@shopwise.test</a></footer>`;
    const page = (title: string, main: string) => `<!doctype html><html lang="en"><head><title>${title} · Shopwise</title></head><body>${header}<main><h1>${title}</h1>${main}</main>${footer}</body></html>`;
    const img = (alt: string) => `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="40" height="40"${settings.fixed || alt ? ` alt="${alt || "photo"}"` : ""}>`;
    const card = (i: number) => `<a class="card" href="/product/${i}" style="display:inline-block;width:150px;margin:4px">${img(`Product ${i}`)}<span>Product ${i}</span> <span>₹${100 + i * 7}</span></a>`;
    // ---- API ----
    if (p === "/api/signup" && req.method === "POST") { const b = JSON.parse(body || "{}"); if (!b.email || !b.password || !b.name) return json({ error: "All fields are required" }, 400); if (users.has(b.email)) return json({ error: "Already registered" }, 409); users.set(b.email, { password: b.password, name: b.name }); return json({ ok: true }); }
    if (p === "/api/login" && req.method === "POST") { const b = JSON.parse(body || "{}"); if (users.get(b.email)?.password !== b.password) return json({ error: "Invalid email or password" }, 401); const id = Math.random().toString(36).slice(2); sessions.set(id, b.email); return json({ ok: true }, 200, { "set-cookie": `ws=${id}; Path=/; HttpOnly` }); }
    if (p === "/api/profile" && req.method === "POST") { if (!user) return json({ error: "Sign in" }, 401); const b = JSON.parse(body || "{}"), rec = users.get(user)!; rec.address = b.address; if (settings.fixed) rec.phone = b.phone; return json({ ok: true, message: "Profile saved" }); }
    if (p === "/sitemap.xml") { res.writeHead(200, { "content-type": "application/xml" }); return res.end(`<?xml version="1.0"?><urlset>${[...fixedPages.filter((x) => !["/login", "/status", "/flaky"].includes(x)), ...Array.from({ length: docs }, (_, i) => `/docs/${i + 1}`), ...Array.from({ length: products }, (_, i) => `/product/${i + 1}`)].map((x) => `<url><loc>http://${req.headers.host}${x}</loc></url>`).join("")}</urlset>`); }
    if (p === "/robots.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end(`User-agent: *\nSitemap: http://${req.headers.host}/sitemap.xml\n`); }
    // ---- sign-in page (open) ----
    if (p === "/login") return send(200, `<!doctype html><html lang="en"><head><title>Sign in · Shopwise</title></head><body>${header}<main>
      <section id="in"><h1>Login</h1><input type="email" id="le" placeholder="Email" aria-label="Email"><input type="password" id="lp" placeholder="Password" aria-label="Password">
        <span id="toUp" style="cursor:pointer" onclick="inS.hidden=true;upS.hidden=false">Create Account</span>
        <button onclick="fetch('/api/login',{method:'POST',body:JSON.stringify({email:le.value,password:lp.value})}).then(r=>{if(r.ok)location.href='/';})">Sign In</button></section>
      <section id="up" hidden><h1>Sign Up</h1><input id="un" placeholder="Full name" aria-label="Full name"><input type="email" id="ue" placeholder="Email" aria-label="Email"><input type="password" id="upw" placeholder="Password" aria-label="Password">
        <button onclick="fetch('/api/signup',{method:'POST',body:JSON.stringify({name:un.value,email:ue.value,password:upw.value})}).then(r=>{if(r.ok){le.value=ue.value;upS.hidden=true;inS.hidden=false;}})">Sign Up</button></section>
      <script>const inS=document.getElementById('in'), upS=document.getElementById('up');</script></main></body></html>`);
    // ---- pages behind sign-in ----
    if (!user) return send(302, "", { location: "/login" });
    if (p === "/") return send(200, page(settings.headline, `<section><h2>Bestsellers</h2>${[1, 2, 3, 4].map(card).join("")}</section>
      <section><h2>Newsletter</h2><form onsubmit="event.preventDefault();nl.textContent='Thank you for subscribing'"><input type="email" name="newsletter" placeholder="Your email" aria-label="Your email" required><button>Subscribe</button></form><p id="nl" role="status"></p></section>`));
    if (p === "/catalog") return send(200, page("Catalogue", `<section id="grid"><h2>All products</h2>${Array.from({ length: Math.min(products, 8) }, (_, i) => card(i + 1)).join("")}</section><div id="more" style="height:30px"></div>
      <script>new IntersectionObserver((e,o)=>{if(e[0].isIntersecting){o.disconnect();grid.insertAdjacentHTML('beforeend',${JSON.stringify(Array.from({ length: Math.max(0, Math.min(products, 16) - 8) }, (_, i) => card(i + 9)).join(""))});}}).observe(document.getElementById('more'));</script>`));
    if (p === "/about") return send(200, page("About us", `<p>Shopwise sells everyday things.</p>${img("")}`));
    if (p === "/contact") return send(200, page("Contact", `<form onsubmit="event.preventDefault();ok.textContent='Message sent'"><input name="name" required placeholder="Your name" aria-label="Your name">${settings.fixed ? `<input type="email" name="email" required aria-label="Email">` : `<input type="email" name="email" required>`}<textarea name="message" required aria-label="Message"></textarea><button>Send message</button></form><p id="ok" role="status"></p>`));
    if (p === "/account") { const rec = users.get(user)!; return send(200, page("My Profile", `<form onsubmit="event.preventDefault();fetch('/api/profile',{method:'POST',body:JSON.stringify({phone:ph.value,address:ad.value})}).then(r=>r.json()).then(j=>msg.textContent=j.message)">
      <label>Full name <input name="name" value="${rec.name}"></label> <label>Email <input type="email" name="email" value="${user}" readonly></label>
      <label>Mobile number <input type="tel" name="phone" id="ph" value="${rec.phone ?? ""}"></label> <label>Address <input name="address" id="ad" value="${rec.address ?? ""}"></label>
      <button>Save changes</button></form><p id="msg" role="status"></p>`)); }
    if (p === "/gift-cards" && settings.regression) return send(503, page("Gift cards", `<p>Service unavailable</p>`));
    if (p === "/status") return send(settings.fixed ? 200 : 500, page("Service status", `<p>${settings.fixed ? "All systems normal" : "Internal error"}</p>`));
    if (p === "/flaky") return send(!settings.fixed && (hits.get("/flaky") ?? 0) <= 2 ? 500 : 200, page("Flaky page", `<p>Sometimes slow.</p>`));
    const d = /^\/docs\/(\d+)$/.exec(p); if (d && Number(d[1]) <= docs) return send(200, page(`Doc ${d[1]}`, `<article><p>Guide number ${d[1]}.</p>${Number(d[1]) < docs ? `<a href="/docs/${Number(d[1]) + 1}">Next guide</a>` : ""}</article>`));
    const pr = /^\/product\/(\d+)$/.exec(p); if (pr && Number(pr[1]) <= products) return send(200, page(`Product ${pr[1]}`, `${img(`Product ${pr[1]}`)}<p>₹${100 + Number(pr[1]) * 7}</p><button>Add to cart</button>`));
    return send(404, page("Page not found", "<p>Nothing here.</p>"));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close(), settings, hits });
  }));
}
