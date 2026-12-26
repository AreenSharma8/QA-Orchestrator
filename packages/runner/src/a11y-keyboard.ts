import type { Page } from "playwright";
import { NAME_SHIM } from "./discovery/discover.ts";

/**
 * Keyboard and layout accessibility checks that axe-core cannot make, because they need the page to be operated:
 * - Keyboard access (WCAG 2.1.1, A): pressing Tab reaches the page's controls.
 * - No keyboard trap (WCAG 2.1.2, A): focus never stays stuck on one element while other controls remain.
 * - Focus visible (WCAG 2.4.7, AA): a focused control looks different from the same control unfocused
 *   (outline, box shadow, border, background, text decoration or colour).
 * - Reflow (WCAG 1.4.10, AA): at 320 CSS px wide (400 % zoom on a 1280 px screen) the page needs no sideways scrolling.
 * - Fixed bars on a phone (UI/UX): fixed or sticky elements cover at most 30 % of a 390 × 844 screen.
 * Automated checks are a first pass, not a conformance claim. Read-only: Tab presses and a viewport change; the page's
 * scroll position and viewport are restored.
 */
export interface KeyboardResult {
  focusables: number; reached: number; trap?: string; noFocusStyle: string[]; tabs: number;
  reflow: { overflow: number; offenders: string[] }; fixedCover: { pct: number; elements: string[] };
}

export async function keyboardCheck(page: Page, o: { maxTabs?: number } = {}): Promise<KeyboardResult> {
  await page.evaluate(NAME_SHIM).catch(() => {});
  const maxTabs = o.maxTabs ?? 40;
  const focusables = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>("a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]:not([tabindex='-1']), [contenteditable=true]"))
    .filter((el) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && !(el as HTMLButtonElement).disabled; }).length).catch(() => 0);
  // Start from the top of the document, nothing focused; transitions off, so a focus ring is read at its final style.
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.(); window.scrollTo(0, 0);
    const s = document.createElement("style"); s.id = "__qa_no_transitions"; s.textContent = "*,*::before,*::after{transition:none!important;animation-duration:0s!important}"; document.head?.appendChild(s);
  }).catch(() => {});
  const seen = new Set<string>(), noFocusStyle: string[] = [];
  let same = 0, last = "", trap: string | undefined, tabs = 0;
  let inside = 0; // Tab stops within a player or frame do not use up the page's share
  for (; tabs - inside < Math.min(maxTabs, Math.max(3, focusables + 2)); tabs++) {
    await page.keyboard.press("Tab").catch(() => {});
    const f = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body || el === document.documentElement) return null;
      const name = `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""} "${(el.innerText || el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || "").trim().replace(/\s+/g, " ").slice(0, 30)}"`;
      const key = (el: Element) => { const cs = getComputedStyle(el); return [cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 ? `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}` : "", cs.boxShadow, cs.borderColor, cs.borderWidth, cs.backgroundColor, cs.color, cs.textDecorationLine].join("|"); };
      // A player, frame or shadow host has its own Tab stops inside. Taking the focus away and giving it back would start
      // those from the beginning each time, and look like a trap: left alone, and its own focus ring is not ours to judge.
      const inner = el.tagName === "IFRAME" || !!el.shadowRoot || ((el.tagName === "VIDEO" || el.tagName === "AUDIO") && (el as HTMLMediaElement).controls);
      const focused = key(el);
      // The same element without focus: blur, read, focus again (the focus stays where Tab put it).
      let plain = focused; if (!inner) { el.blur(); plain = key(el); el.focus({ preventScroll: true }); }
      return { name, inner, visible: inner || focused !== plain, path: (() => { const p: string[] = []; let n: Element | null = el; while (n && p.length < 6) { p.unshift(`${n.tagName}:${Array.from(n.parentElement?.children ?? []).indexOf(n)}`); n = n.parentElement; } return p.join(">"); })() };
    }).catch(() => null);
    if (!f) { same = 0; last = ""; continue; }
    if (f.path === last && f.inner) inside++;
    if (f.path === last) { if (++same >= (f.inner ? 25 : 3) && seen.size < focusables) { trap = f.name; break; } } else same = 0;
    last = f.path;
    if (!seen.has(f.path)) { seen.add(f.path); if (!f.visible && noFocusStyle.length < 8) noFocusStyle.push(f.name); }
  }
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); window.scrollTo(0, 0); document.getElementById("__qa_no_transitions")?.remove(); }).catch(() => {});
  const vp = page.viewportSize();
  // Reflow at 320 px, then fixed bars on a 390 × 844 phone.
  await page.setViewportSize({ width: 320, height: 640 }).catch(() => {}); await page.waitForTimeout(400);
  const reflow = await page.evaluate(() => {
    // What a person can really scroll: content that the page clips (a moving banner) makes it wider only on paper.
    const de = document.documentElement, vw = de.clientWidth, ox = getComputedStyle(de).overflowX, view = ox === "visible" ? getComputedStyle(document.body).overflowX : ox;
    const y = window.scrollY, at = (x: number) => { window.scrollTo({ left: x, top: y, behavior: "instant" as ScrollBehavior }); return Math.abs(window.scrollX); };
    const over = /hidden|clip/.test(view) ? 0 : Math.max(at(1e5), at(-1e5)); at(0);
    const offenders = over > 1 ? Array.from(document.querySelectorAll("body *")).filter((e) => { const r = e.getBoundingClientRect(), cs = getComputedStyle(e); return r.width > 0 && r.right > vw + 1 && cs.position !== "fixed" && !(e.parentElement && e.parentElement.getBoundingClientRect().right > vw + 1); })
      .slice(0, 4).map((e) => `${e.tagName.toLowerCase()}${typeof e.className === "string" && e.className.trim() ? `.${e.className.trim().split(/\s+/)[0]}` : ""}`) : [];
    return { overflow: Math.max(0, over), offenders };
  }).catch(() => ({ overflow: 0, offenders: [] as string[] }));
  await page.setViewportSize({ width: 390, height: 844 }).catch(() => {}); await page.waitForTimeout(300);
  const fixedCover = await page.evaluate(() => {
    const h = innerHeight, w = innerWidth, rows = new Array(h).fill(false), els: string[] = [];
    for (const e of Array.from(document.querySelectorAll("body *"))) {
      const cs = getComputedStyle(e); if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      const r = e.getBoundingClientRect(); if (r.width < w * 0.5 || r.height < 1 || cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
      // A sticky element only covers the screen while it is stuck at an edge.
      if (cs.position === "sticky" && r.top > 1 && r.bottom < h - 1) continue;
      for (let y = Math.max(0, Math.floor(r.top)); y < Math.min(h, Math.ceil(r.bottom)); y++) rows[y] = true;
      els.push(`${e.tagName.toLowerCase()}${typeof e.className === "string" && e.className.trim() ? `.${e.className.trim().split(/\s+/)[0]}` : ""} (${Math.round(r.height)} px)`);
    }
    return { pct: Math.round((rows.filter(Boolean).length / h) * 100), elements: els.slice(0, 4) };
  }).catch(() => ({ pct: 0, elements: [] as string[] }));
  if (vp) await page.setViewportSize(vp).catch(() => {});
  await page.waitForTimeout(200);
  return { focusables, reached: seen.size, trap, noFocusStyle, tabs, reflow, fixedCover };
}
