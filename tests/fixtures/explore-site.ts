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
export function startExploreSite(): Promise<{ url: string; close: () => void; hits: Map<string, number>; settings: { checkoutLive: boolean } }> {
  const hits = new Map<string, number>(), settings = { checkoutLive: false };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, "http://x");
    hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
    const html = (s: string, code = 200) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8" }); res.end(s); };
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
