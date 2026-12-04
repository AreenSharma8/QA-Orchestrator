import http from "node:http";

/**
 * A local shop that behaves like the common MERN "Forever" storefront (the design of the Kana by Kavya site):
 * /login has a Login form with a "Create account" switch that adds a Name field; the API answers
 * {"success":false,"message":"User doesn't exists"} for an unknown email and "Invalid credentials" for a wrong password;
 * after login or sign-up the page stores a token and goes to the home page. Messages appear as toasts.
 */
export function startForeverShop(port = 0, o: { brokenProducts?: boolean; loginDelayMs?: number; liveLike?: boolean; registerTimeouts?: number } = {}): Promise<{ url: string; users: Map<string, { name: string; password: string }>; calls: string[]; close: () => void }> {
  const users = new Map<string, { name: string; password: string }>(), calls: string[] = [];
  const layout = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;color:#333}header{display:flex;gap:24px;align-items:center;padding:16px 40px;border-bottom:1px solid #eee}
header b{font-size:22px;margin-right:auto}nav a{margin-right:16px;color:#333;text-decoration:none;font-size:13px}main{max-width:900px;margin:30px auto;padding:0 20px}
form{display:flex;flex-direction:column;gap:12px;width:340px;margin:40px auto}input{padding:10px;border:1px solid #888}button{background:#000;color:#fff;padding:10px;border:0;cursor:pointer}
.row{display:flex;justify-content:space-between;font-size:13px}.row p{cursor:pointer;margin:0}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.card{border:1px solid #eee;padding:12px}.Toastify__toast{position:fixed;top:16px;right:16px;padding:12px 16px;border-radius:6px;color:#fff;font-size:14px}
.Toastify__toast--error{background:#e74c3c}.Toastify__toast--success{background:#07bc0c}</style></head>
<body><header><b>FOREVER</b><nav><a href="/">HOME</a><a href="/collection">COLLECTION</a><a href="/about">ABOUT</a></nav><a href="/login" aria-label="account">👤</a></header><main>${body}</main>
<script>window.toast=(m,t)=>{const d=document.createElement('div');d.className='Toastify__toast Toastify__toast--'+t;d.setAttribute('role','alert');d.textContent=m;document.body.appendChild(d);setTimeout(()=>d.remove(),15000)}</script></body></html>`;
  const login = layout("Login", `<script>fetch('/api/product/list').then(r=>r.json()).then(j=>{if(!j.success)toast(j.message,'error')})</script><form id="f"><h2 id="title">Login</h2>
  <input id="name" name="name" placeholder="Name" style="display:none">
  <input id="email" type="email" name="email" placeholder="Email" required>
  <input id="password" type="password" name="password" placeholder="Password" required>
  <div class="row"><p>Forgot your password?</p><p id="switch">Create account</p></div>
  <button id="go" type="submit">Sign In</button></form>
  <script>let mode='Login';const $=(i)=>document.getElementById(i);
  $('switch').onclick=()=>{mode=mode==='Login'?'Sign Up':'Login';$('title').textContent=mode;$('name').style.display=mode==='Login'?'none':'block';$('go').textContent=mode==='Login'?'Sign In':'Sign Up';$('switch').textContent=mode==='Login'?'Create account':'Login Here'};
  $('f').onsubmit=async(e)=>{e.preventDefault();const body=mode==='Login'?{email:$('email').value,password:$('password').value}:{name:$('name').value,email:$('email').value,password:$('password').value};
    const r=await fetch(mode==='Login'?'/api/user/login':'/api/user/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(r=>r.json());
    if(r.success){localStorage.setItem('token',r.token);location.href='/'}else{toast(r.message,'error')}};</script>`);
  const loginPage = o.liveLike ? login.replace(/ name="[^"]*"/g, "") : login;
  let registerTimeouts = o.registerTimeouts ?? 0;
  const home = layout("Home", `<h1>LATEST COLLECTIONS</h1><div class="grid" id="g"></div><p id="who"></p>
  <script>fetch('/api/product/list').then(r=>r.json()).then(j=>{if(!j.success){toast(j.message,'error');return}g.innerHTML=j.products.map(p=>'<div class="card"><div style="height:120px;background:#f3f3f3"></div><p>'+p.name+'</p><b>₹'+p.price+'</b></div>').join('')});
  who.textContent=localStorage.getItem('token')?'Signed in':'Guest';</script>`);
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const html = (s: string, code = 200) => { res.writeHead(code, { "content-type": "text/html; charset=utf-8" }); res.end(s); };
    const json = (o: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    let body: Record<string, string> = {};
    if (req.method === "POST") { let b = ""; for await (const c of req) b += c; try { body = JSON.parse(b || "{}"); } catch { /* ignore */ } }
    calls.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/") return html(home);
    if (u.pathname === "/login") return html(loginPage);
    if (u.pathname === "/collection" || u.pathname === "/about") return html(layout(u.pathname.slice(1), `<h1>${u.pathname.slice(1).toUpperCase()}</h1>`));
    if (u.pathname === "/api/product/list" && o.brokenProducts) return json({ success: false, message: "Operation `products.find()` buffering timed out after 10000ms" });
    if (u.pathname === "/api/product/list") return json({ success: true, products: [{ name: "Women Round Neck Cotton Top", price: 100 }, { name: "Men Slim Fit Shirt", price: 150 }, { name: "Kids Hoodie", price: 120 }] });
    if (u.pathname === "/api/user/login" && req.method === "POST") {
      if (o.loginDelayMs) await new Promise((r) => setTimeout(r, o.loginDelayMs));
      const usr = users.get(String(body.email).toLowerCase());
      if (!usr) return json({ success: false, message: "User doesn't exists" });
      if (usr.password !== body.password) return json({ success: false, message: "Invalid credentials" });
      return json({ success: true, token: "tok-" + Buffer.from(String(body.email)).toString("base64url") });
    }
    if (u.pathname === "/api/user/register" && req.method === "POST") {
      // Like the live backend while its database is waking up (note its misspelled "mesaage" key).
      if (registerTimeouts > 0) { registerTimeouts--; return json({ success: false, mesaage: "Operation `users.findOne()` buffering timed out after 10000ms" }); }
      const email = String(body.email ?? "").toLowerCase();
      if (users.has(email)) return json({ success: false, message: "User already exists" });
      if (!body.name || !email || String(body.password ?? "").length < 8) return json({ success: false, message: "Please enter a strong password" });
      users.set(email, { name: body.name, password: body.password });
      return json({ success: true, token: "tok-" + Buffer.from(email).toString("base64url") });
    }
    html(layout("Not found", "<h1>404</h1>"), 404);
  });
  return new Promise((r) => server.listen(port, "127.0.0.1", () => r({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/`, users, calls, close: () => server.close() })));
}
