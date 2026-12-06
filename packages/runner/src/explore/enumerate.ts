import crypto from "node:crypto";
import type { Frame, Locator, Page } from "playwright";

/**
 * enumerate: list every interactable on the current page, deterministically, with no model involved.
 *
 * Sources, merged: the DOM (links, buttons, form controls, ARIA widget roles, [onclick], [tabindex], contenteditable,
 * pointer-cursor elements), the browser's accessibility tree (Chromium: any node with an interactive role, even one
 * the selectors miss), and every frame of the page. Before listing, the page is scrolled to the end so lazily loaded
 * content exists. Then things that hide other things are opened one at a time (3-dot / overflow menus, menus that
 * open on hover, ARIA popups, closed <details>, inactive tabs); what they reveal is listed with `revealedBy`, and each
 * one is closed again so the page is left as found.
 *
 * Every element gets a STABLE id: a hash of what it is (frame, role, normalised accessible name with numbers masked,
 * tag, link path, field name, landmark) plus its position among identical elements. The same element has the same id
 * across observations, reloads and runs, so the state graph and the knowledge store can refer to it.
 */
export interface Interactable {
  id: string;
  frame: string;                 // "" for the main document, else the frame's URL path (+ name)
  tag: string; role: string; name: string; type?: string;
  href?: string;                 // absolute URL for links
  position: { x: number; y: number; width: number; height: number }; // page coordinates (frames offset into the page)
  snippet: string;               // short outerHTML
  visible: boolean; inViewport: boolean; disabled: boolean;
  landmark?: string;             // header, nav, main, footer, aside, form, menu, dialog, tablist ...
  region?: string;               // the page region it sits in: header, nav, main, footer, aside (a menu inside the header is "header")
  form?: string;                 // the form it belongs to ("form0", "form1", ... in its frame), so a submit button knows its fields
  attrs: { id?: string; name?: string; placeholder?: string; ariaLabel?: string; testId?: string };
  revealedBy?: { id: string; how: "click" | "hover" };
  source: ("dom" | "ax" | "pointer")[];
  signature: string;             // what the id is computed from (for the knowledge store)
}
export interface Enumeration {
  url: string; title: string; elements: Interactable[];
  frames: number; expanded: { id: string; name: string; how: "click" | "hover"; revealed: number }[];
  scrolledTo: number; axOnly: number; ms: number; notes: string[];
}
/** scroll: "once" (default) scrolls a page address only the first time in a run; true always; false never. */
export interface EnumerateOptions { expand?: boolean; maxExpand?: number; scroll?: boolean | "once"; ax?: boolean }

interface Raw { mark: string; tag: string; role: string; name: string; type: string; href: string; rect: { x: number; y: number; width: number; height: number };
  snippet: string; visible: boolean; inViewport: boolean; disabled: boolean; landmark: string; region: string; form: string; attrs: Interactable["attrs"]; toggler: string; source: ("dom" | "ax" | "pointer")[]; expanded: string }

const INTERACTIVE_ROLES = ["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "checkbox", "radio", "switch", "combobox", "textbox", "searchbox", "slider", "spinbutton", "option", "treeitem", "listbox"];

/** Runs inside a frame (self-contained). Marks each element with data-qa-e so it can be found again. */
function collectInFrame(arg: { roles: string[]; prefix: string }): Raw[] {
  const vis = (el: Element) => {
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (!(r.width > 1 && r.height > 1 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.02)) return false;
    // The browser's own answer where it has one (content of a closed <details>, content-visibility, hidden ancestors).
    const cv = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
    if (cv && !cv.call(el, { checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })) return false;
    const d = el.closest("details:not([open])"); return !(d && !el.closest("summary"));
  };
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const text = (el: Element) => clean((el as HTMLElement).innerText ?? el.textContent);
  const implicitRole = (el: Element): string => {
    const tag = el.tagName.toLowerCase(), type = (el.getAttribute("type") ?? "").toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") return ({ checkbox: "checkbox", radio: "radio", search: "searchbox", button: "button", submit: "button", reset: "button", image: "button", range: "slider", number: "spinbutton" } as Record<string, string>)[type] ?? "textbox";
    if ((el as HTMLElement).isContentEditable) return "textbox";
    return "generic";
  };
  const accName = (el: Element): string => {
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const t = lb.split(/\s+/).map((id) => text(document.getElementById(id) ?? document.createElement("i"))).join(" ").trim(); if (t) return t; }
    const al = el.getAttribute("aria-label"); if (al?.trim()) return clean(al);
    const id = el.getAttribute("id");
    if (id) { const l = document.querySelector(`label[for="${CSS.escape(id)}"]`); if (l && text(l)) return text(l); }
    const wrap = el.closest("label"); if (wrap && wrap !== el && text(wrap)) return text(wrap);
    const tag = el.tagName.toLowerCase();
    if (tag === "input") { const t = (el.getAttribute("type") ?? "").toLowerCase(); if (["button", "submit", "reset"].includes(t)) return clean((el as HTMLInputElement).value); }
    const t = text(el); if (t) return t.slice(0, 120);
    const img = el.querySelector("img[alt]"); if (img?.getAttribute("alt")?.trim()) return clean(img.getAttribute("alt"));
    const svgTitle = el.querySelector("svg title"); if (svgTitle?.textContent?.trim()) return clean(svgTitle.textContent);
    return clean(el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("name") || el.getAttribute("value"));
  };
  const landmarkOf = (el: Element) => {
    const lm = el.closest("[role=menu],[role=menubar],[role=dialog],[role=tablist],[role=tabpanel],header,nav,footer,aside,form,main,[role=navigation],[role=banner],[role=contentinfo],[role=search],details");
    if (!lm) return "";
    return lm.getAttribute("role") || lm.tagName.toLowerCase();
  };
  const REGION: Record<string, string> = { banner: "header", navigation: "nav", contentinfo: "footer", main: "main", complementary: "aside" };
  const forms = Array.from(document.querySelectorAll("form"));
  const formOf = (el: Element) => { const f = (el as HTMLInputElement).form ?? el.closest("form"); return f ? `form${forms.indexOf(f)}` : ""; };
  const regionOf = (el: Element) => {
    const r = el.closest("header,nav,footer,aside,main,[role=banner],[role=navigation],[role=contentinfo],[role=main],[role=complementary]");
    if (!r) return ""; const role = r.getAttribute("role"); return (role && REGION[role]) || r.tagName.toLowerCase();
  };
  const sel = "a[href],button,input:not([type=hidden]),select,textarea,summary,[onclick],[tabindex]:not([tabindex='-1']),[contenteditable=''],[contenteditable=true],[data-qa-ax]," + arg.roles.map((r) => `[role=${r}]`).join(",");
  // Query the document and every open shadow root inside it (web components hide their controls there).
  const deepAll = (q: string): HTMLElement[] => {
    const out: HTMLElement[] = [], roots: (Document | ShadowRoot)[] = [document];
    while (roots.length) {
      const r = roots.shift()!;
      out.push(...Array.from(r.querySelectorAll<HTMLElement>(q)));
      r.querySelectorAll("*").forEach((el) => { if ((el as HTMLElement).shadowRoot) roots.push((el as HTMLElement).shadowRoot!); });
    }
    return out;
  };
  const base = deepAll(sel);
  // Script-made clickables (a React onClick on a <div>) show only as a pointer cursor: take the outermost such element.
  const inBase = new Set(base);
  const pointer = deepAll("div,span,li,p,img,svg,i,label").filter((el) => {
    if (inBase.has(el) || getComputedStyle(el).cursor !== "pointer") return false;
    if (base.some((b) => b.contains(el) || el.contains(b))) return false;
    const p = el.parentElement; return !(p && p !== document.body && getComputedStyle(p).cursor === "pointer");
  });
  const out: Raw[] = [];
  const seen = new Set<Element>();
  [...base.map((el) => [el, "dom"] as const), ...pointer.map((el) => [el, "pointer"] as const)].forEach(([el, src], k) => {
    if (seen.has(el)) return; seen.add(el);
    // a label wrapping an input is the same control as the input
    if (el.tagName === "LABEL" && el.querySelector("input,select,textarea")) return;
    const visible = vis(el);
    if (!visible) return; // hidden ones are listed when something reveals them (see expansion)
    const r = el.getBoundingClientRect();
    // An element keeps the marker it got first, so a locator made earlier still finds it after a re-scan.
    const mark = el.getAttribute("data-qa-e") || `${arg.prefix}${k}`; el.setAttribute("data-qa-e", mark);
    const tag = el.tagName.toLowerCase(), role = el.getAttribute("role") || implicitRole(el);
    const html = el.outerHTML.replace(/\s+/g, " ");
    const haspopup = el.getAttribute("aria-haspopup"), expanded = el.getAttribute("aria-expanded") ?? "";
    const name = accName(el);
    const toggler = (tag === "summary" && !(el.parentElement as HTMLDetailsElement | null)?.open) ? "details"
      : role === "tab" && el.getAttribute("aria-selected") !== "true" ? "tab"
      : (haspopup && haspopup !== "false") || expanded === "false" ? "popup"
      : /^(⋮|⋯|…|\.\.\.|•••|more|more options|options|menu|open menu|actions)$/i.test(name) && !(tag === "a" && /^https?:/.test((el as HTMLAnchorElement).href) && !(el as HTMLAnchorElement).href.endsWith("#")) ? "popup" : "";
    out.push({
      mark, tag, role, name, type: (el.getAttribute("type") ?? "").toLowerCase(), href: tag === "a" ? (el as HTMLAnchorElement).href : "",
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) },
      snippet: html.length > 220 ? `${html.slice(0, 200)}…` : html, visible, inViewport: r.bottom > 0 && r.top < innerHeight,
      disabled: (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true", landmark: landmarkOf(el), region: regionOf(el), form: formOf(el),
      attrs: { id: el.getAttribute("id") ?? undefined, name: el.getAttribute("name") ?? undefined, placeholder: el.getAttribute("placeholder") ?? undefined, ariaLabel: el.getAttribute("aria-label") ?? undefined, testId: el.getAttribute("data-testid") ?? undefined },
      toggler, source: [el.hasAttribute("data-qa-ax") && !el.matches(sel.replace(",[data-qa-ax]", "")) ? "ax" : src], expanded,
    });
  });
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/\d+([.,]\d+)?/g, "#").replace(/\s+/g, " ").trim().slice(0, 80);
const pathOf = (u: string) => { try { const x = new URL(u); return x.origin === "null" ? u : `${x.host}${x.pathname}`; } catch { return u; } };
const frameKey = (f: Frame, main: Frame) => (f === main ? "" : `${pathOf(f.url())}${f.name() ? `#${f.name()}` : ""}`);

/** Adds the accessibility tree's interactive nodes the selectors might miss (Chromium only, main frame). */
async function markAxNodes(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page).catch(() => undefined);
  if (!cdp) return;
  try {
    const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as { nodes: { role?: { value?: string }; backendDOMNodeId?: number; ignored?: boolean }[] };
    for (const n of nodes) {
      if (n.ignored || !n.backendDOMNodeId || !INTERACTIVE_ROLES.includes(String(n.role?.value ?? ""))) continue;
      const r = (await cdp.send("DOM.resolveNode", { backendNodeId: n.backendDOMNodeId }).catch(() => undefined)) as { object?: { objectId?: string } } | undefined;
      if (r?.object?.objectId) await cdp.send("Runtime.callFunctionOn", { objectId: r.object.objectId, functionDeclaration: "function(){ if (this.nodeType === 1) this.setAttribute('data-qa-ax','1'); }" }).catch(() => {});
    }
  } catch { /* not Chromium, or the tree is unavailable: the DOM sources still apply */ } finally { await cdp.detach().catch(() => {}); }
}

/** Page addresses (origin + path) already scrolled, per browser context: one run scrolls each page once. */
const scrolledPaths = new WeakMap<object, Set<string>>();
const pageKey = (page: Page) => { try { const u = new URL(page.url()); return u.origin + u.pathname; } catch { return page.url(); } };
/** True when this page's address was already scrolled in this run (a reload or a return to it does not scroll again). */
export const wasScrolled = (page: Page) => scrolledPaths.get(page.context())?.has(pageKey(page)) ?? false;
/** Scrolls the page to the end once per run (see wasScrolled). Returns the height reached, 0 when it was already scrolled. */
export async function scrollOnce(page: Page): Promise<number> { return wasScrolled(page) ? 0 : scrollFull(page); }

/** Scrolls to the end in steps (lazy content loads), then back to the top. Returns the height reached. */
export async function scrollFull(page: Page, maxSteps = 40): Promise<number> {
  { const ctx = page.context(); let set = scrolledPaths.get(ctx); if (!set) scrolledPaths.set(ctx, (set = new Set())); set.add(pageKey(page)); }
  let reached = 0;
  for (let i = 0; i < maxSteps; i++) {
    const at = await page.evaluate(() => { window.scrollBy(0, Math.round(innerHeight * 0.6)); return { y: scrollY + innerHeight, h: document.documentElement.scrollHeight }; }).catch(() => ({ y: 0, h: 0 }));
    reached = at.y;
    await page.waitForTimeout(250); // slowly: lazily loaded sections appear as they come into view
    if (at.y >= at.h - 2) { await page.waitForTimeout(300); const h2 = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => at.h); if (h2 <= at.h + 2) break; }
  }
  await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
  await waitQuiet(page);
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  return reached;
}

/**
 * Waits until the page stops changing: no DOM change for `quietMs` (at most `maxMs`). Lazily loaded content is added
 * by script some time after it scrolls into view, often with no request; without this wait a busy machine lists the
 * page before that content exists, and the same page would look like two different states.
 */
export async function waitQuiet(page: Page, quietMs = 300, maxMs = 2500): Promise<void> {
  await page.evaluate("window.__name = window.__name || function (x) { return x; }").catch(() => {});
  await page.evaluate(({ quietMs, maxMs }) => new Promise<void>((resolve) => {
    let t = setTimeout(done, quietMs); const stop = setTimeout(done, maxMs);
    const mo = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, quietMs); });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    function done() { mo.disconnect(); clearTimeout(t); clearTimeout(stop); resolve(); }
  }), { quietMs, maxMs }).catch(() => {});
}

async function collectAll(page: Page, round: string): Promise<{ frame: Frame; raw: Raw }[]> {
  const main = page.mainFrame(), out: { frame: Frame; raw: Raw }[] = [];
  for (const [fi, f] of page.frames().entries()) {
    if (f.isDetached()) continue;
    await f.evaluate("window.__name = window.__name || function (x) { return x; }").catch(() => {}); // tsx-compiled helpers reference __name
    const raws = await f.evaluate(collectInFrame, { roles: INTERACTIVE_ROLES, prefix: `${round}f${fi}e` }).catch(() => [] as Raw[]);
    if (!raws.length) continue;
    let off = { x: 0, y: 0 };
    if (f !== main) { const box = await (await f.frameElement().catch(() => null))?.boundingBox().catch(() => null); const sc = await page.evaluate(() => ({ x: scrollX, y: scrollY })).catch(() => ({ x: 0, y: 0 })); if (box) off = { x: Math.round(box.x + sc.x), y: Math.round(box.y + sc.y) }; }
    for (const r of raws) { r.rect.x += off.x; r.rect.y += off.y; out.push({ frame: f, raw: r }); }
  }
  return out;
}

function toElements(items: { frame: Frame; raw: Raw }[], page: Page, counts = new Map<string, number>()): (Interactable & { _mark: string; _frame: Frame; _toggler: string; _expanded: string })[] {
  const main = page.mainFrame();
  return items.map(({ frame, raw }) => {
    const fk = frameKey(frame, main);
    const signature = [fk, raw.role, norm(raw.name), raw.tag, raw.href ? pathOf(raw.href).replace(/^[^/]*/, "") : "", raw.attrs.name ?? raw.attrs.placeholder ?? "", raw.landmark].join("|");
    const n = counts.get(signature) ?? 0; counts.set(signature, n + 1);
    const id = `e${crypto.createHash("sha1").update(`${signature}#${n}`).digest("hex").slice(0, 10)}`;
    return { id, frame: fk, tag: raw.tag, role: raw.role, name: raw.name, type: raw.type || undefined, href: raw.href || undefined, position: raw.rect, snippet: raw.snippet,
      visible: raw.visible, inViewport: raw.inViewport, disabled: raw.disabled, landmark: raw.landmark || undefined, region: raw.region || undefined, form: raw.form ? `${fk}#${raw.form}` : undefined, attrs: raw.attrs, source: raw.source, signature: `${signature}#${n}`,
      _mark: raw.mark, _frame: frame, _toggler: raw.toggler, _expanded: raw.expanded };
  });
}

/** Where each element of the page's latest enumeration is (its frame and DOM marker), so it can be acted on by id. */
let enumSeq = 0; // makes DOM markers unique per enumeration, so a marker from an earlier page load never matches a new element
const handles = new WeakMap<Page, Map<string, { frame: Frame; mark: string; revealedBy: Interactable["revealedBy"] }>>();

/**
 * Finds an element of the latest enumeration of this page by its stable id. If it sits in a menu or panel, the
 * control that reveals it is opened first (hover or click, as recorded). If the marker is gone (the page re-rendered),
 * the page is listed again (quickly, without opening menus) and the id looked up afresh. Returns null when the element
 * is no longer on the page.
 */
export async function locate(page: Page, id: string): Promise<Locator | null> {
  const find = async () => {
    const h = handles.get(page)?.get(id); if (!h || h.frame.isDetached()) return null;
    const loc = h.frame.locator(`[data-qa-e="${h.mark}"]`).first();
    return (await loc.count().catch(() => 0)) ? { loc, h } : null;
  };
  let got = await find();
  // Not found: list the page again, quickly first, then opening its menus and panels (for an element inside one).
  if (!got) { await enumerate(page, { expand: false, scroll: false }); got = await find(); }
  if (!got) { await enumerate(page, { scroll: false }); got = await find(); }
  // Still missing: it may be lazily loaded further down a page that was opened again without scrolling.
  if (!got) { await scrollFull(page); await enumerate(page, { expand: false, scroll: false }); got = await find(); }
  if (!got) return null;
  if (got.h.revealedBy) {
    const opener = await locate(page, got.h.revealedBy.id);
    if (opener) { if (got.h.revealedBy.how === "hover") await opener.hover({ timeout: 3000 }).catch(() => {}); else if (!(await got.loc.isVisible().catch(() => false))) await opener.click({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(250); }
  }
  return got.loc;
}

/** Lists every interactable of the page (see the module comment). Leaves the page as it found it. */
export async function enumerate(page: Page, o: EnumerateOptions = {}): Promise<Enumeration> {
  const t0 = Date.now(), notes: string[] = [];
  const already = o.scroll === true ? false : wasScrolled(page);
  const scrolledTo = o.scroll === false || already ? 0 : await scrollFull(page);
  if (o.ax !== false) await markAxNodes(page);
  const counts = new Map<string, number>();
  const seq = ++enumSeq;
  const first = toElements(await collectAll(page, `a${seq}_`), page, counts);
  const all = new Map(first.map((e) => [e.id, e]));
  const expanded: Enumeration["expanded"] = [];
  const startUrl = page.url();

  if (o.expand !== false) {
    const togglers = first.filter((e) => e._toggler && !e.disabled).slice(0, o.maxExpand ?? 20);
    for (const t of togglers) {
      const before = new Set([...all.values()].map((e) => e.signature.replace(/#\d+$/, "")));
      const loc = t._frame.locator(`[data-qa-e="${t._mark}"]`).first();
      if (!(await loc.count().catch(() => 0))) continue;
      const originallySelectedTab = t._toggler === "tab" ? await t._frame.locator("[role=tab][aria-selected=true]").first().getAttribute("data-qa-e").catch(() => null) : null;
      let how: "hover" | "click" | undefined, fresh: ReturnType<typeof toElements> = [];
      const newOnes = async () => toElements(await collectAll(page, `x${seq}_${expanded.length}_`), page, new Map(counts)).filter((e) => !before.has(e.signature.replace(/#\d+$/, "")));
      // Hover first (menus that open on mouse-over), then click.
      if (t._toggler === "popup") { await loc.hover({ timeout: 2000 }).catch(() => {}); await page.waitForTimeout(250); fresh = await newOnes(); if (fresh.length) how = "hover"; }
      if (!fresh.length) {
        await loc.click({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(300);
        if (page.url() !== startUrl) { notes.push(`"${t.name}" navigated instead of opening a menu; went back`); await page.goBack({ timeout: 10_000 }).catch(() => {}); await page.waitForLoadState("domcontentloaded").catch(() => {}); continue; }
        fresh = await newOnes(); if (fresh.length) how = "click";
      }
      // Register what it revealed (ids computed with the shared counts, so a revealed duplicate gets its own ordinal).
      if (how) {
        const registered = toElements(fresh.map((e) => ({ frame: e._frame, raw: { mark: e._mark, tag: e.tag, role: e.role, name: e.name, type: e.type ?? "", href: e.href ?? "", rect: e.position, snippet: e.snippet, visible: e.visible, inViewport: e.inViewport, disabled: e.disabled, landmark: e.landmark ?? "", region: e.region ?? "", form: e.form?.replace(/^.*#/, "") ?? "", attrs: e.attrs, toggler: e._toggler, source: e.source, expanded: e._expanded } })), page, counts);
        for (const e of registered) if (!all.has(e.id)) all.set(e.id, { ...e, revealedBy: { id: t.id, how } });
        expanded.push({ id: t.id, name: t.name, how, revealed: registered.length });
      }
      // Close it again, so the next toggler starts from the same page.
      await page.keyboard.press("Escape").catch(() => {});
      if (how === "hover") await page.mouse.move(0, 0).catch(() => {});
      if (t._toggler === "details" && await t._frame.evaluate((m) => (document.querySelector(`[data-qa-e="${m}"]`)?.parentElement as HTMLDetailsElement | null)?.open, t._mark).catch(() => false)) await loc.click({ timeout: 2000 }).catch(() => {});
      if (t._toggler === "popup" && (await loc.getAttribute("aria-expanded").catch(() => null)) === "true") await loc.click({ timeout: 2000 }).catch(() => {});
      if (originallySelectedTab) await t._frame.locator(`[data-qa-e="${originallySelectedTab}"]`).first().click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(150);
    }
  }
  // Earlier entries stay (an element inside a menu that is closed now is still reachable through its opener); a stale
  // one simply no longer matches anything, since markers are never reused.
  const prev = handles.get(page), next = new Map([...all.values()].map((e) => [e.id, { frame: e._frame, mark: e._mark, revealedBy: e.revealedBy }]));
  for (const [k, v] of prev ?? []) if (!next.has(k)) next.set(k, v);
  handles.set(page, next);
  const elements = [...all.values()].map(({ _mark: _m, _frame: _f, _toggler: _t, _expanded: _x, ...e }) => e);
  return { url: page.url(), title: await page.title().catch(() => ""), elements, frames: page.frames().length, expanded, scrolledTo, axOnly: elements.filter((e) => e.source.includes("ax")).length, ms: Date.now() - t0, notes };
}
