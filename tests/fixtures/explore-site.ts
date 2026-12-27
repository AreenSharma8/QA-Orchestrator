import http from "node:http";

/**
 * Fixture site for the explore engine (no real website needed). Interactables are deliberately hard to find:
 * a 3-dot overflow menu, a menu that opens on hover only, tabs, an accordion, a lazily loaded section, a same-origin
 * iframe, clickable <div>/<span> without links, a text link inside a paragraph, a cookie banner and a promo modal.
 * Pages: home, login (forgot-password and signup links), a login variant WITHOUT a signup link, signup, forgot,
 * a small shop with a cart count, terms, report, account (with Log out), settings (a confirm dialog, Delete account),
 * help (an external link, a mailto link, a new-tab link, a page answering 500, a button that throws).
 */
const shell = (title: string, body: string, opts: { banner?: boolean; modal?: boolean } = {}) => `<!doctype html><html><head><title>${title}</title>
<style>
  body{font:16px Arial;margin:0} header{display:flex;gap:12px;padding:10px;border-bottom:1px solid #ddd}
  .menu{display:none;position:absolute;background:#fff;border:1px solid #ccc;padding:6px} .menu.open{display:block}
  .hovermenu{position:relative;display:inline-block} .hovermenu .menu{top:20px} .hovermenu:hover .menu{display:block}
  [role=tabpanel][hidden]{display:none} #banner{position:fixed;bottom:0;left:0;right:0;background:#222;color:#fff;padding:12px}
  #modal{position:fixed;inset:0;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center}
  #modal .box{background:#fff;padding:20px}
</style></head><body>
<header><a href="/">Home</a><a href="/shop">Shop</a><a href="/login">Login</a>
  <span class="hovermenu"><span tabindex="0" role="button" aria-haspopup="menu">Company</span><span class="menu" role="menu"><a role="menuitem" href="/about">About us</a><a role="menuitem" href="/careers">Careers</a></span></span>
  <span style="margin-left:auto;position:relative"><button id="kebab" aria-label="More options" aria-haspopup="menu" aria-expanded="false" onclick="const m=document.getElementById('more');m.classList.toggle('open');this.setAttribute('aria-expanded',m.classList.contains('open'))">⋮</button>
  <div id="more" class="menu" role="menu" style="right:0"><a role="menuitem" href="/settings">Settings</a><a role="menuitem" href="/help">Help centre</a><button role="menuitem" onclick="location.href='/report'">Report a problem</button></div></span>
</header>
<main style="padding:16px">${body}</main>
<footer style="padding:16px;border-top:1px solid #ddd"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></footer>
${opts.banner ? `<div id="banner" role="region" aria-label="Cookie consent">We use cookies. <button onclick="banner.remove()">Accept all</button> <button id="reject" onclick="banner.remove();window.__rejected=1">Reject non-essential</button></div>` : ""}
${opts.modal ? `<div id="modal" role="dialog" aria-modal="true" aria-label="Newsletter"><div class="box">Join our newsletter! <button aria-label="Close" onclick="modal.remove()">×</button></div></div>` : ""}
</body></html>`;

export const HOME_BODY = `<h1>Welcome</h1>
<p>New here? Read our <a href="/terms">terms of service</a> before you start.</p>
<div onclick="location.href='/shop'" style="cursor:pointer;padding:8px;border:1px solid #aaa">Browse the shop</div>
<span role="button" tabindex="0" onclick="document.title='promo'">Show promo</span>
<div role="tablist"><button role="tab" aria-selected="true" aria-controls="p1" id="t1"
  onclick="p2.hidden=true;p1.hidden=false;t2.setAttribute('aria-selected','false');this.setAttribute('aria-selected','true')">Overview</button><button role="tab" aria-selected="false" aria-controls="p2" id="t2"
  onclick="p1.hidden=true;p2.hidden=false;t1.setAttribute('aria-selected','false');this.setAttribute('aria-selected','true')">Details</button></div>
<div role="tabpanel" id="p1">Overview text</div><div role="tabpanel" id="p2" hidden><a href="/specs">Full specifications</a></div>
<details><summary>Shipping questions</summary><a href="/shipping">Shipping policy</a></details>
<qa-rating></qa-rating>
<script>customElements.define('qa-rating', class extends HTMLElement { connectedCallback() { const r = this.attachShadow({ mode: 'open' }); r.innerHTML = '<button aria-label="Rate this page">★★★★★</button>'; r.querySelector('button').onclick = (e) => { e.target.textContent = 'Thanks'; }; } });</script>
<iframe id="chat" src="/frame" style="width:300px;height:120px;border:1px solid #ccc"></iframe>
<div style="height:2200px"></div>
<section id="lazy">Loading more…</section>
<script>new IntersectionObserver((es,o)=>{if(es[0].isIntersecting){lazy.innerHTML='<a href="/blog">Read the blog</a> <button onclick="document.title=\\'subscribed\\'">Subscribe</button>';o.disconnect();}}).observe(lazy);</script>`;

const LOGIN = (signup: boolean) => `<h1>Log in</h1><form action="/account" method="get"><label>Email <input type="email" name="email"></label>
<label>Password <input type="password" name="password"></label><button type="submit">Log in</button></form>
<p><a href="/forgot">Forgot password?</a></p>${signup ? `<p>No account? <a href="/signup">Create one</a></p>` : ""}`;

/** `settings.checkoutLive`: the checkout switches to a live key with no Cash on Delivery (a site that changed, for replay). */
export function startExploreSite(): Promise<{ url: string; close: () => void; hits: Map<string, number>; settings: { checkoutLive: boolean; sortBroken: boolean; verifyBroken: boolean; plusBroken: boolean } }> {
  const hits = new Map<string, number>(), settings = { checkoutLive: false, sortBroken: false, verifyBroken: false, plusBroken: false };
  const orders: { id: number; item: string; status: string; payment: boolean; paymentMethod: string; date: number }[] = [];
  // The gated shop (/gate/*): users who signed up, and signed-in sessions (cookie "gs").
  const users = new Map<string, string>(), sessions = new Set<string>();
  // The journey shop's profile: the name given at sign-up, the session's account, and the extra details saved later.
  const names = new Map<string, string>(), sessUser = new Map<string, string>(), profiles = new Map<string, { phone?: string; address?: string }>();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
    const html = (s: string, code = 200, headers: Record<string, string> = {}) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8", ...headers }); res.end(s); };
    const json = (o: unknown, code = 200, headers: Record<string, string> = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(o)); };
    const sid = /(?:^|;\s*)gs=([a-z0-9]+)/.exec(req.headers.cookie ?? "")?.[1], signedIn = !!sid && sessions.has(sid);
    if (u.pathname.startsWith("/gate/")) {
      let body = ""; for await (const c of req) body += c;
      const b = body ? JSON.parse(body) as Record<string, string> : {};
      const header = `<header style="display:flex;gap:12px;padding:10px"><a href="/gate/home">Home</a><a href="/gate/collection">Collection</a><a href="/gate/cart">Cart (0)</a>${signedIn ? `<a href="/gate/logout">Log out</a>` : `<a href="/gate/login">Login</a>`}</header>`;
      switch (u.pathname) {
        case "/gate/api/signup": if (!b.email || !b.password || !b.name) return json({ error: "All fields are required" }, 400); if (users.has(b.email)) return json({ error: "Email already registered" }, 409); users.set(b.email, b.password); names.set(b.email, b.name); hits.set("SIGNED UP", (hits.get("SIGNED UP") ?? 0) + 1); return json({ ok: true });
        case "/gate/api/login": { if (users.get(b.email) !== b.password) return json({ error: "Invalid email or password" }, 401); const id = Math.random().toString(36).slice(2); sessions.add(id); sessUser.set(id, b.email); return json({ ok: true }, 200, { "set-cookie": `gs=${id}; Path=/; HttpOnly` }); }
        case "/gate/logout": if (sid) sessions.delete(sid); hits.set("GATE LOGGED OUT", 1); return html("", 302, { location: "/gate/login", "set-cookie": "gs=; Path=/; Max-Age=0" });
        case "/gate/login": return html(`<!doctype html><title>Lotus</title>${header}<main>
          <div id="toast" style="position:fixed;top:10px;right:10px"></div>
          <section id="in"><h1>Login</h1><input type="email" id="le" placeholder="Email"><input type="password" id="lp" placeholder="Password">
            <span id="toUp" style="cursor:pointer" onclick="inS.hidden=true;upS.hidden=false">Create Account</span>
            <button onclick="fetch('/gate/api/login',{method:'POST',body:JSON.stringify({email:le.value,password:lp.value})}).then(r=>r.json().then(j=>{if(r.ok)location.href='/gate/home';else{toast.textContent=j.error;setTimeout(()=>toast.textContent='',1500);}}))">Sign In</button></section>
          <section id="up" hidden><h1>Sign Up</h1><input id="un" placeholder="Full name"><input type="email" id="ue" placeholder="Email"><input type="password" id="upw" placeholder="Password">
            <span style="cursor:pointer" onclick="upS.hidden=true;inS.hidden=false">Login Here</span>
            <button onclick="fetch('/gate/api/signup',{method:'POST',body:JSON.stringify({name:un.value,email:ue.value,password:upw.value})}).then(r=>r.json().then(j=>{if(r.ok){le.value=ue.value;upS.hidden=true;inS.hidden=false;}else{toast.textContent=j.error;setTimeout(()=>toast.textContent='',1500);}}))">Sign Up</button></section>
          <script>const inS=document.getElementById('in'), upS=document.getElementById('up');</script></main>`);
        // Orders (the journey shop): like the beta site, a Razorpay order is created as "Order Placed" with payment false
        // when the payment window opens; the test bank's Success verifies it (unless settings.verifyBroken).
        case "/gate/api/order": { const o = { id: orders.length + 1, item: b.item, status: "Order Placed", payment: false, paymentMethod: b.method, date: Date.now() }; orders.push(o); return json({ success: true, order: o }); }
        case "/gate/api/verify": { const o = orders.find((x) => x.id === Number(b.id)); if (o && !settings.verifyBroken) o.payment = true; return json({ success: !!o && !settings.verifyBroken }); }
        case "/gate/api/orders": return json({ success: true, orders });
        case "/gate/api/profile": { const em = sid ? sessUser.get(sid) : undefined; if (!em) return json({ error: "Sign in" }, 401); profiles.set(em, { phone: b.phone, address: b.address }); return json({ success: true, message: "Profile saved" }); }
        // A page that forgot to require signing in (the login gate must report it).
        case "/gate/open": return html(`<!doctype html><title>Lotus</title>${header}<h1>Shipping information</h1><p>We ship across India.</p>`);
        default:
          if (!signedIn) return html("", 302, { location: "/gate/login" });
          // The journey shop (/gate/k/*): sections, filters, sorting, sizes, a bag kept in localStorage, a footer.
          if (u.pathname.startsWith("/gate/k/")) {
            const P = [{ n: "Men Cotton Shirt", c: "Men", p: 799 }, { n: "Women Silk Saree", c: "Women", p: 2499 }, { n: "Kids Party Frock", c: "Kids", p: 599 }, { n: "Women Printed Kurti", c: "Women", p: 1299 }];
            const kh = `<header style="display:flex;gap:12px;padding:10px"><a href="/gate/k/home">Home</a><a href="/gate/k/collection">Collection</a><a href="/gate/k/cart" id="bag">Bag <span id="badge">0</span></a><a href="/gate/k/profile">Profile</a></header>
              <script>addEventListener('DOMContentLoaded',()=>{badge.textContent=JSON.parse(localStorage.bag||'[]').length})</script>`;
            const card = (i: number) => `<a href="/gate/k/product/${i}" style="display:inline-block;width:160px;height:60px;margin:4px;border:1px solid #ccc"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="${P[i].n}" width="1" height="1">${P[i].n} ₹${P[i].p}</a>`;
            const foot = `<footer style="padding:10px"><a href="/gate/k/collection">Collection</a> <a href="/gate/k/missing">Shipping Information</a> <a href="tel:+919876543210">+91 9876543210</a> <a href="mailto:hello@lotus.example">hello@lotus.example</a></footer>`;
            const k = u.pathname.slice("/gate/k".length);
            if (k === "/home") return html(`<!doctype html><title>Lotus</title>${kh}<h1>Welcome</h1><section><h2>Latest Collection</h2>${card(0)}${card(1)}${card(2)}</section><section><h2>Best Seller</h2>${card(3)}${card(1)}</section>
              <section><h2>Newsletter</h2><form onsubmit="event.preventDefault();nl.textContent='Thank you for subscribing'"><input type="email" name="newsletter" placeholder="Your email" required><button>Subscribe</button></form><p id="nl" role="status"></p></section>${foot}`);
            if (k === "/profile") { const em = sid ? sessUser.get(sid) ?? "" : "", pr = profiles.get(em) ?? {}; return html(`<!doctype html><title>Lotus</title>${kh}<h1>My Profile</h1>
              <form onsubmit="event.preventDefault();fetch('/gate/api/profile',{method:'POST',body:JSON.stringify({phone:ph.value,address:ad.value})}).then(r=>r.json()).then(j=>msg.textContent=j.message||j.error)">
              <label>Full name <input name="name" value="${names.get(em) ?? ""}"></label> <label>Email <input type="email" name="email" value="${em}" readonly></label>
              <label>Mobile number <input type="tel" name="phone" id="ph" value="${pr.phone ?? ""}"></label> <label>Address <input name="address" id="ad" value="${pr.address ?? ""}"></label>
              <button>Save changes</button></form><p id="msg" role="status"></p>${foot}`); }
            if (k === "/collection") return html(`<!doctype html><title>Lotus</title>${kh}<h1>All collections</h1>
              <div><label><input type="checkbox" value="Men"> Men</label> <label><input type="checkbox" value="Women"> Women</label> <label><input type="checkbox" value="Kids"> Kids</label></div>
              <select id="sort"><option>Relevant</option><option>Price: Low to High</option><option>Price: High to Low</option></select><div id="list"></div>
              <script>const P=${JSON.stringify(P)}, broken=${settings.sortBroken};
                function draw(){const on=[...document.querySelectorAll('input:checked')].map(x=>x.value);let items=P.map((x,i)=>({...x,i})).filter(x=>!on.length||on.includes(x.c));
                  const s=sort.selectedIndex; if(s===1)items.sort((a,b)=>broken?b.p-a.p:a.p-b.p); if(s===2)items.sort((a,b)=>broken?a.p-b.p:b.p-a.p);
                  list.innerHTML=items.map(x=>'<a href="/gate/k/product/'+x.i+'" style="display:inline-block;width:160px;height:60px;margin:4px;border:1px solid #ccc">'+x.n+' ₹'+x.p+'</a>').join('')}
                document.querySelectorAll('input').forEach(x=>x.onchange=draw); sort.onchange=draw; draw();</script>${foot}`);
            const m = /^\/product\/(\d)$/.exec(k);
            if (m) { const it = P[Number(m[1])]; return html(`<!doctype html><title>Lotus</title>${kh}<h1>${it.n}</h1><p>A soft ${it.c.toLowerCase()} garment in breathable cotton with fine embroidery.</p><p>₹${it.p}</p>
              <div>Select size <button onclick="window.size='S'">S</button><button onclick="window.size='M'">M</button><button onclick="window.size='L'">L</button></div><div id="msg" role="alert"></div>
              <button onclick="if(!window.size){msg.textContent='Select a size';return;}const b=JSON.parse(localStorage.bag||'[]');b.push('${it.n}');localStorage.bag=JSON.stringify(b);badge.textContent=b.length;msg.textContent='Added to cart'">Add to cart</button>${foot}`); }
            // The bag: one row per item with − / quantity / + (settings.plusBroken: + does nothing), and the total.
            if (k === "/cart") return html(`<!doctype html><title>Lotus</title>${kh}<h1>Your bag</h1><ul id="items"></ul><p>Total: ₹<span id="total">0</span></p>
              <script>const P=${JSON.stringify(P)}, plusBroken=${settings.plusBroken}; const q={}; JSON.parse(localStorage.bag||'[]').forEach(n=>q[n]=(q[n]||0)+1);
                function draw(){const ns=Object.keys(q); items.innerHTML=ns.map((n,i)=>'<li>'+n+' <button aria-label="decrease" data-i="'+i+'">−</button><span>'+q[n]+'</span><button aria-label="increase" data-i="'+i+'">+</button></li>').join('')||'<li>Your bag is empty</li>';
                  total.textContent=ns.reduce((t,n)=>t+q[n]*P.find(x=>x.n===n).p,0);
                  items.querySelectorAll('button').forEach(b=>b.onclick=()=>{const n=ns[+b.dataset.i]; if(b.textContent==='+'){if(!plusBroken)q[n]++;}else if(q[n]>1)q[n]--; draw();});}
                draw();</script>
              <button onclick="location.href='/gate/k/checkout'">Proceed to checkout</button>${foot}`);
            if (k === "/checkout") return html(`<!doctype html><title>Lotus</title>${kh}<script>window.KEY="rzp_test_FixtureKey1234";</script><h1>Delivery information</h1>
              <input placeholder="First name"><input placeholder="Last name"><input placeholder="Email address" type="email"><input placeholder="Street"><input placeholder="City"><input placeholder="PIN code"><input placeholder="Phone" type="tel">
              <h2>Payment method</h2><button onclick="window.pm='Razorpay'">Razorpay</button> <button onclick="window.pm='COD'">Cash on Delivery</button> <div id="rzbox"></div>
              <button onclick="const item=(JSON.parse(localStorage.bag||'[]')[0]||'');
                fetch('/gate/api/order',{method:'POST',body:JSON.stringify({item,method:window.pm||'COD'})}).then(r=>r.json()).then(j=>{
                  if((window.pm||'COD')==='COD'){location.href='/gate/k/orders';return;}
                  window.oid=j.order.id; rzbox.innerHTML='<iframe src=&quot;/gate/k/razorpay-frame?oid='+j.order.id+'&quot; style=&quot;width:420px;height:260px&quot;></iframe>';})">Place order</button>`);
            if (k === "/razorpay-frame") return html(`<!doctype html><body style="font:13px Arial"><div>Payment Options</div><div>UPI</div><div>Cards</div><div>Netbanking</div>
              <input placeholder="Card Number"><input placeholder="MM / YY"><input placeholder="CVV">
              <button onclick="if(document.querySelector('input').value.replace(/\\D/g,'')==='4386289407660153')window.open('/gate/k/razorpay-bank?oid=${u.searchParams.get("oid")}','bank')">Continue</button></body>`);
            if (k === "/razorpay-bank") return html(`<!doctype html><body><p>Test bank</p><button onclick="fetch('/gate/api/verify',{method:'POST',body:JSON.stringify({id:${Number(u.searchParams.get("oid")) || 0}})}).then(()=>{window.opener&&window.opener.parent&&(window.opener.parent.location.href='/gate/k/orders');window.close();})">Success</button> <button>Failure</button></body>`);
            if (k === "/orders") return html(`<!doctype html><title>Lotus</title>${kh}<h1>My orders</h1><div id="list">Loading…</div><button>Track Order</button>
              <script>fetch('/gate/api/orders',{method:'POST'}).then(r=>r.json()).then(j=>{list.innerHTML=j.orders.map(o=>'<p>'+o.item+' — '+o.status+' — Payment: '+(o.payment?'Paid':'Pending')+' — Method: '+o.paymentMethod+'</p>').join('')||'No orders'})</script>`);
            if (k === "/wide") return html(`<!doctype html><title>Lotus</title>${kh}<h1>Size guide</h1><div style="width:900px;background:#eee">A size table that is wider than a phone screen</div>${foot}`);
            return html(`<!doctype html><title>Lotus</title>${kh}<h1>Page not found</h1>`, 404);
          }
          if (u.pathname === "/gate/home") return html(`<!doctype html><title>Lotus</title>${header}<h1>Welcome back</h1><a href="/gate/collection">Shop the collection</a>`);
          if (u.pathname === "/gate/collection") return html(`<!doctype html><title>Lotus</title>${header}<h1>Collection</h1><p>Cart: <span id="count">0</span> item(s)</p><input type="search" placeholder="Search products"><button onclick="count.textContent=+count.textContent+1">Add to cart</button>`);
          if (u.pathname === "/gate/cart") return html(`<!doctype html><title>Lotus</title>${header}<h1>Your cart</h1><p>Your cart is empty</p><a href="/gate/checkout">Checkout</a>`);
          if (u.pathname === "/gate/checkout") return html(`<!doctype html><title>Lotus</title>${header}<h1>Checkout</h1><p>Nothing to pay for yet.</p>`);
          return html(`<!doctype html><title>Lotus</title>${header}<h1>Not found</h1>`, 404);
      }
    }
    switch (u.pathname) {
      case "/": return html(shell("Home", HOME_BODY, { banner: true, modal: true }));
      case "/frame": return html(`<!doctype html><body style="font:14px Arial"><p>Need help?</p><button onclick="document.body.dataset.chat=1">Start chat</button> <a href="/help" target="_top">Help centre</a></body>`);
      case "/login": return html(shell("Log in", LOGIN(true)));
      case "/login-nosignup": return html(shell("Log in", LOGIN(false)));
      case "/signup": return html(shell("Sign up", `<h1>Create account</h1><form action="/account" method="get"><input name="name" placeholder="Full name"><input type="email" name="email" placeholder="Email"><input type="password" name="password" placeholder="Password"><label><input type="checkbox" name="terms"> I accept the <a href="/terms">terms</a></label><button type="submit">Sign up</button></form><p>Have an account? <a href="/login">Log in</a></p>`));
      case "/forgot": return html(shell("Reset password", `<h1>Reset your password</h1><form action="/forgot-sent" method="get"><input type="email" name="email" placeholder="Email"><button>Send reset link</button></form>`));
      case "/forgot-sent": return html(shell("Check your email", "<p>If an account exists, we sent a link.</p>"));
      case "/shop": return html(shell("Shop", `<h1>Shop</h1><p>Cart: <span id="count">0</span> item(s)</p><ul>
        <li>Blue shirt ₹500 <button onclick="count.textContent=+count.textContent+1">Add to cart</button></li>
        <li>Red shirt ₹700 <button onclick="count.textContent=+count.textContent+1">Add to cart</button></li></ul>
        <select aria-label="Sort by"><option>Featured</option><option>Price</option></select> <input type="search" placeholder="Search products">`));
      case "/account": return html(shell("Account", `<h1>My account</h1><p><a href="/logout">Log out</a></p>`));
      case "/logout": hits.set("LOGGED OUT", 1); return html(shell("Logged out", "<p>You are logged out.</p>"));
      case "/settings": return html(shell("Settings", `<h1>Settings</h1><button onclick="if (confirm('Clear all history?')) document.title='cleared'">Clear history</button>
        <button onclick="location.href='/deleted'">Delete account</button> <button onclick="location.href='/profile-removed'">Remove profile</button>`));
      case "/profile-removed": hits.set("PROFILE REMOVED", 1); return html(shell("Removed", "<p>Profile removed.</p>"));
      case "/deleted": hits.set("DELETED", 1); return html(shell("Deleted", "<p>Account deleted.</p>"));
      case "/help": return html(shell("Help", `<h1>Help</h1><p><a href="https://example.org/partner">Partner site</a> · <a href="mailto:help@example.test">Email us</a>
        · <a href="/terms" target="_blank">Terms in a new tab</a> · <a href="/broken">Status page</a></p><button onclick="null.boom()">Run diagnostics</button>`));
      case "/broken": return html(shell("Error", "<h1>Something went wrong</h1>"), 500);
      // A small store with a checkout (no header): Cash on Delivery and a card payment whose fields sit in a frame, like a
      // gateway's. ?gw=test puts a test-mode publishable key on the page, ?gw=live a live one, ?cod=0 removes Cash on Delivery.
      case "/store": return html(`<!doctype html><title>Store</title><h1>Store</h1><p>Cart: <span id="count">0</span> item(s)</p>
        <button onclick="count.textContent=+count.textContent+1">Add to cart</button> <a href="/store/checkout${u.search}">Checkout</a>`);
      case "/store/checkout": {
        const gw = settings.checkoutLive ? "live" : u.searchParams.get("gw") ?? "test", cod = !settings.checkoutLive && u.searchParams.get("cod") !== "0";
        const key = gw === "live" ? "pk_live_51FixtureLiveKey0000" : gw === "test" ? "pk_test_51FixtureTestKey0000" : "";
        return html(`<!doctype html><title>Checkout</title><h1>Checkout</h1>${key ? `<script>window.STRIPE_KEY = "${key}";</script>` : ""}
          <form id="co" onsubmit="return false"><input name="name" placeholder="Full name"> <input type="tel" name="phone" placeholder="Phone">
          <input name="address" placeholder="Address"> <input name="pincode" placeholder="Pincode">
          <fieldset><legend>Payment</legend>${cod ? `<label><input type="radio" name="pay" value="cod"> Cash on Delivery</label>` : ""}
          <label><input type="radio" name="pay" value="card"> Card (Stripe)</label></fieldset>
          <iframe id="cardframe" src="/store/card-frame" style="width:320px;height:90px;border:1px solid #ccc"></iframe>
          <p id="msg"></p><button type="button" onclick="
            const pay = (document.querySelector('input[name=pay]:checked') || {}).value;
            const num = cardframe.contentDocument.querySelector('input[name=cardnumber]').value.replace(/\\D/g, '');
            if (!pay) msg.textContent = 'Choose a payment method';
            else if (!co.name.value || !co.address.value) msg.textContent = 'Address required';
            else if (pay === 'card' && num !== '4242424242424242') msg.textContent = 'Card declined';
            else location.href = '/store/placed?pay=' + pay;">Place order</button></form>`);
      }
      case "/store/card-frame": return html(`<!doctype html><body style="font:13px Arial"><input name="cardnumber" autocomplete="cc-number" placeholder="Card number">
        <input name="exp-date" autocomplete="cc-exp" placeholder="MM / YY"> <input name="cvc" autocomplete="cc-csc" placeholder="CVC"> <input name="postal" autocomplete="postal-code" placeholder="ZIP"></body>`);
      case "/store/placed": hits.set(`ORDER ${u.searchParams.get("pay")}`, (hits.get(`ORDER ${u.searchParams.get("pay")}`) ?? 0) + 1);
        return html(`<!doctype html><title>Thank you</title><h1>Thank you!</h1><p>Your order has been placed. Order #1001 (${u.searchParams.get("pay") === "card" ? "paid by card" : "cash on delivery"}).</p>`);
      // A site with nothing but a sign-in (no header, no sign-up link anywhere): for "absent" findings.
      case "/bare/login": return html(`<!doctype html><title>Sign in</title><h1>Sign in</h1><form action="/bare/account" method="get"><input type="email" name="email" placeholder="Email">
        <input type="password" name="password" placeholder="Password"><button>Log in</button></form><p><a href="/bare/forgot">Forgot password?</a></p>`);
      case "/bare/forgot": return html(`<!doctype html><title>Reset</title><form action="/bare/sent" method="get"><input type="email" name="email" placeholder="Email"><button>Send reset link</button></form>`);
      case "/bare/sent": return html(`<!doctype html><title>Sent</title><p>Check your email for a reset link.</p>`);
      case "/bare/account": return html(u.searchParams.get("email")?.endsWith("@registered.test") ? `<!doctype html><title>Account</title><p>Welcome back.</p>` : `<!doctype html><title>Sign in</title><p>Invalid email or password.</p><p><a href="/bare/login">Try again</a></p>`);
      default: return html(shell(u.pathname.slice(1) || "Page", `<h1>${u.pathname.slice(1)}</h1>`));
    }
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close(), hits, settings })));
}
