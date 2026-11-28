/** Runs INSIDE the page (passed to page.evaluate), so it must be fully self-contained.
 *  kind: "page" (UI inventory), "validation" (invalid fields + visible alerts), "variants", "totals", "cartcount", "payment", "cartremove". */
export function inspect(kind: string): unknown {
  const vis = (el: Element) => { const st = getComputedStyle(el); return (el as HTMLElement).getClientRects().length > 0 && st.visibility !== "hidden" && st.display !== "none"; };
  const txt = (el: Element) => (((el as HTMLElement).innerText ?? el.textContent ?? "") as string).replace(/\s+/g, " ").trim();
  const q = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const uniq = (css: string) => { try { return document.querySelectorAll(css).length === 1; } catch { return false; } };
  const cssPath = (el: Element): string => {
    const parts: string[] = []; let e: Element | null = el;
    while (e && e !== document.body && parts.length < 10) {
      const id = e.getAttribute("id");
      if (id && uniq(`#${CSS.escape(id)}`)) { parts.unshift(`#${CSS.escape(id)}`); break; }
      const p: Element | null = e.parentElement; if (!p) break;
      const same = Array.from(p.children).filter((c) => c.tagName === e!.tagName);
      parts.unshift(same.length > 1 ? `${e.tagName.toLowerCase()}:nth-of-type(${same.indexOf(e) + 1})` : e.tagName.toLowerCase());
      e = p;
    }
    return (parts[0]?.startsWith("#") ? "" : "body > ") + parts.join(" > ");
  };
  const sel = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute("id"); if (id && uniq(`#${CSS.escape(id)}`)) return `#${CSS.escape(id)}`;
    for (const a of ["name", "placeholder", "aria-label", "data-testid"]) { const v = el.getAttribute(a); if (v && uniq(`${tag}[${a}="${q(v)}"]`)) return `${tag}[${a}="${q(v)}"]`; }
    const t = txt(el);
    if (t && t.length <= 60) { const same = Array.from(document.querySelectorAll(tag)).filter((x) => txt(x) === t && vis(x)); if (same.length === 1) return `${tag}:text-is("${q(t)}")`; }
    return cssPath(el);
  };
  const labelOf = (el: Element) => {
    const id = el.getAttribute("id"); const l = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
    return (l ? txt(l) : "") || (el.closest("label") ? txt(el.closest("label")!) : "") || el.getAttribute("aria-label") || "";
  };
  const field = (el: Element) => {
    const i = el as HTMLInputElement;
    return { tag: el.tagName.toLowerCase(), type: (el.getAttribute("type") || (el.tagName === "SELECT" ? "select" : el.tagName === "TEXTAREA" ? "textarea" : "text")).toLowerCase(), name: el.getAttribute("name") || "", id: el.getAttribute("id") || "", placeholder: el.getAttribute("placeholder") || "", label: labelOf(el), required: !!i.required, selector: sel(el), options: el.tagName === "SELECT" ? Array.from((el as HTMLSelectElement).options).map((o) => o.text.trim()).slice(0, 30) : undefined };
  };
  const inputsIn = (root: Element | Document) => Array.from(root.querySelectorAll("input,select,textarea")).filter((e) => vis(e) && !["hidden", "submit", "button", "image", "reset"].includes((e.getAttribute("type") || "").toLowerCase()));
  const clickable = (el: Element) => ({ text: txt(el) || el.getAttribute("value") || el.getAttribute("aria-label") || "", selector: sel(el), href: (el as HTMLAnchorElement).href || undefined });

  if (kind === "validation") {
    const invalid = Array.from(document.querySelectorAll("input,textarea,select")).filter((e) => vis(e) && !(e as HTMLInputElement).checkValidity()).map((e) => (e as HTMLInputElement).validationMessage).filter(Boolean);
    const alerts = Array.from(document.querySelectorAll('[role=alert],[role=status],.Toastify__toast,[class*="toast"],[class*="error"],[class*="alert"]')).filter(vis).map(txt).filter((t) => t && t.length < 300);
    return { invalid: [...new Set(invalid)], alerts: [...new Set(alerts)] };
  }
  if (kind === "variants") {
    const labels = Array.from(document.querySelectorAll("p,span,label,h3,h4,h5,div,legend")).filter((e) => vis(e) && e.children.length <= 1 && /^(select\s+)?(a\s+)?(size|colou?r|variant)s?\s*:?$/i.test(txt(e)));
    for (const l of labels) {
      for (const scope of [l.parentElement, l.nextElementSibling, l.parentElement?.nextElementSibling]) {
        if (!scope) continue;
        const opts = Array.from(scope.querySelectorAll("button,[role=button],[role=radio],li,span,div")).filter((o) => vis(o) && o !== l && !o.contains(l) && o.children.length === 0 && txt(o).length > 0 && txt(o).length <= 12);
        if (opts.length >= 1) return { label: txt(l), options: opts.slice(0, 20).map((o) => ({ text: txt(o), selector: sel(o) })) };
      }
    }
    const s = Array.from(document.querySelectorAll("select")).find((e) => vis(e) && /size|colou?r|variant/i.test(`${e.getAttribute("name")} ${labelOf(e)}`));
    if (s) return { label: labelOf(s) || "select", options: Array.from((s as HTMLSelectElement).options).filter((o) => o.value).map((o) => ({ text: o.text.trim(), selector: `${sel(s)}>>option=${o.text.trim()}` })) };
    return null;
  }
  if (kind === "totals") {
    const num = (s: string) => { const m = s.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/g); return m ? Number(m[m.length - 1]) : undefined; };
    // smallest element first: a container holding "Subtotal ... Shipping ... Total" must not be read as the subtotal
    const rows = Array.from(document.querySelectorAll("div,p,li,tr,dl,span,td")).filter(vis).sort((x, y) => txt(x).length - txt(y).length);
    const find = (re: RegExp) => { for (const el of rows) { const t = txt(el); if (t.length > 80 || !re.test(t)) continue; const v = num(t.replace(re, "")); if (v !== undefined) return v; } return undefined; };
    return { subtotal: find(/sub\s*-?\s*total/i), shipping: find(/shipping(\s*fee)?|delivery(\s*(fee|charges?))?/i), total: find(/^\s*(grand\s+)?total\b/i) };
  }
  if (kind === "cartcount") {
    const links = Array.from(document.querySelectorAll('a[href*="cart"],a[href*="bag"]')).filter(vis);
    for (const a of links) { const badge = Array.from(a.querySelectorAll("*")).find((e) => /^\d+$/.test(txt(e)) && e.children.length === 0); if (badge) return { selector: sel(badge), value: Number(txt(badge)), cartHref: (a as HTMLAnchorElement).href }; }
    return links[0] ? { selector: "", value: 0, cartHref: (links[0] as HTMLAnchorElement).href } : null;
  }
  if (kind === "payment") {
    const out: { text: string; selector: string }[] = [];
    for (const el of Array.from(document.querySelectorAll("label,p,span,div,button,li")).filter(vis)) {
      const t = txt(el); if (el.children.length > 1 || !t || t.length > 40) continue;
      if (/razorpay|stripe|paypal|cash on delivery|\bcod\b|upi|net ?banking|credit|debit|card/i.test(t)) out.push({ text: t, selector: sel(el) });
    }
    for (const img of Array.from(document.querySelectorAll("img")).filter(vis)) { const s = (img.getAttribute("src") || "") + " " + (img.getAttribute("alt") || ""); const m = s.match(/razorpay|stripe|paypal|upi|cod/i); if (m) out.push({ text: `[logo] ${m[0].toLowerCase()}`, selector: sel(img) }); }
    const seen = new Set<string>(); return out.filter((o) => (seen.has(o.text) ? false : (seen.add(o.text), true))).slice(0, 10);
  }
  if (kind === "cartremove") {
    const el = Array.from(document.querySelectorAll('img,button,[role=button],svg')).find((e) => vis(e) && /bin|trash|delete|remove/i.test(`${e.getAttribute("src") || ""} ${e.getAttribute("alt") || ""} ${e.getAttribute("aria-label") || ""} ${e.tagName === "BUTTON" ? txt(e) : ""}`));
    return el ? { text: el.getAttribute("alt") || txt(el) || "remove", selector: sel(el) } : null;
  }

  // ---- kind === "page" ----
  const forms: { selector: string; fields: unknown[]; submit?: unknown }[] = [];
  for (const f of Array.from(document.querySelectorAll("form")).filter(vis)) {
    const sub = f.querySelector('button[type=submit],input[type=submit]') || Array.from(f.querySelectorAll("button")).find(vis);
    forms.push({ selector: sel(f), fields: inputsIn(f).map(field), submit: sub ? clickable(sub) : undefined });
  }
  for (const pw of inputsIn(document).filter((e) => e.getAttribute("type") === "password" && !e.closest("form"))) {
    let c: Element | null = pw.parentElement; while (c && !Array.from(c.querySelectorAll("button")).some(vis)) c = c.parentElement;
    if (c) { const sub = Array.from(c.querySelectorAll("button")).find(vis)!; forms.push({ selector: sel(c), fields: inputsIn(c).map(field), submit: clickable(sub) }); }
  }
  const buttons = Array.from(document.querySelectorAll('button,[role=button],input[type=submit],input[type=button]')).filter(vis).slice(0, 80).map(clickable);
  const links = Array.from(document.querySelectorAll("a[href]")).filter(vis).slice(0, 300).map(clickable);
  const navLinks = Array.from(document.querySelectorAll("nav a[href], header a[href]")).filter(vis).slice(0, 40).map(clickable);
  const revealers = Array.from(document.querySelectorAll("a,button,p,span,div,[role=button]")).filter((e) => vis(e) && e.children.length === 0 && /^(create (an )?account|sign ?up|register( now)?)$/i.test(txt(e))).map(clickable);
  const backToLogin = Array.from(document.querySelectorAll("a,button,p,span,div,[role=button]")).filter((e) => vis(e) && e.children.length === 0 && /^(login here|sign in|log ?in|already have an account.*)$/i.test(txt(e))).map(clickable);
  const h1 = document.querySelector("h1") || document.querySelector("h2");
  return {
    title: document.title.trim(), h1: h1 ? txt(h1).slice(0, 120) : "",
    forms, buttons, links, navLinks, revealers, backToLogin,
    selects: inputsIn(document).filter((e) => e.tagName === "SELECT").map(field),
    checkboxes: inputsIn(document).filter((e) => ["checkbox", "radio"].includes((e.getAttribute("type") || "").toLowerCase())).map(field),
    hasPassword: inputsIn(document).some((e) => e.getAttribute("type") === "password"),
    signature: [document.title, ...Array.from(document.querySelectorAll("h1,h2,h3")).map(txt), ...buttons.map((b) => b.text), ...links.slice(0, 60).map((l) => l.href)].join("|"),
  };
}
