import type { Page } from "playwright";

/**
 * observe: let the page settle, then clear what covers it. Site-agnostic: consent banners and modal dialogs are found
 * by role, ARIA and common wording, never by a site's own selectors.
 *
 * Consent banners: the privacy-preserving choice wins ("Reject", "Only necessary", "Decline") over "Accept"; if a
 * banner offers no such choice it is closed or, last, accepted. Modal dialogs: their close control, else Escape.
 * Everything dismissed is reported, so the step log shows it.
 */
export interface Dismissed { kind: "consent" | "modal"; label: string; how: string }
export interface Observed { url: string; title: string; dismissed: Dismissed[]; settledMs: number }

export async function settle(page: Page, o: { idleMs?: number } = {}): Promise<number> {
  const t0 = Date.now();
  await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: o.idleMs ?? 8000 }).catch(() => {});
  await page.waitForTimeout(150); // a frame for late scripts (banners often mount after idle)
  return Date.now() - t0;
}

const REJECT = /^(reject( all| non-?essential)?|decline( all)?|deny|only (strictly )?necessary|necessary only|use necessary cookies only|refuse( all)?)$/i;
const CLOSE = /^(close|dismiss|no,? thanks|not now|maybe later|skip|×|✕|✖|x)$/i;
const ACCEPT = /^(accept( all)?( cookies)?|agree|i agree|allow( all)?|got it|ok(ay)?|continue)$/i;

export async function dismissOverlays(page: Page): Promise<Dismissed[]> {
  await page.evaluate("window.__name = window.__name || function (x) { return x; }").catch(() => {}); // compiled helpers reference __name
  const found = await page.evaluate(({ reject, close, accept }) => {
    const R = new RegExp(reject, "i"), C = new RegExp(close, "i"), A = new RegExp(accept, "i");
    const vis = (el: Element) => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return r.width > 1 && r.height > 1 && cs.visibility !== "hidden" && cs.display !== "none"; };
    const name = (el: Element) => ((el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.getAttribute("title") || "") as string).replace(/\s+/g, " ").trim();
    const covers = (el: Element) => { const cs = getComputedStyle(el); return cs.position === "fixed" || cs.position === "sticky" || el.matches("[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]"); };
    // Overlay roots: dialogs, and fixed/sticky containers that mention cookies or consent.
    const roots = Array.from(document.querySelectorAll<HTMLElement>("[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true],[role=region],[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[id*=gdpr i],[class*=banner i],[class*=modal i],[class*=popup i],div,section,aside"))
      .filter((el) => vis(el) && covers(el)).filter((el, _, all) => !all.some((o) => o !== el && o.contains(el)))
      // Topmost first: a modal over a cookie banner must be closed before the banner can be clicked.
      .map((el, k) => ({ el, z: Number(getComputedStyle(el).zIndex) || 0, k, modal: el.matches("[role=dialog],[role=alertdialog],dialog[open],[aria-modal=true]") ? 1 : 0 }))
      .sort((a, b) => b.modal - a.modal || b.z - a.z || b.k - a.k).map((x) => x.el);
    const out: { marker: string; kind: "consent" | "modal"; label: string; how: string }[] = [];
    roots.slice(0, 6).forEach((root, k) => {
      const text = (root.innerText || "").slice(0, 400);
      const consent = /cookie|consent|privacy|gdpr|tracking/i.test(text + " " + (root.getAttribute("aria-label") ?? ""));
      const buttons = Array.from(root.querySelectorAll<HTMLElement>("button,[role=button],a,input[type=button],input[type=submit]")).filter(vis);
      const pick = (re: RegExp) => buttons.find((b) => re.test(name(b)));
      const choice = consent ? (pick(R) ? ["reject", pick(R)!] : pick(C) ? ["close", pick(C)!] : pick(A) ? ["accept (no reject option)", pick(A)!] : undefined)
        : (pick(C) ? ["close", pick(C)!] : undefined);
      const marker = `qa-ov-${k}`;
      if (choice) (choice[1] as HTMLElement).setAttribute("data-qa-dismiss", marker);
      if (choice || !consent) out.push({ marker: choice ? marker : "", kind: consent ? "consent" : "modal", label: (root.getAttribute("aria-label") || text.slice(0, 60)).replace(/\s+/g, " ").trim(), how: choice ? `${choice[0]}: "${name(choice[1] as HTMLElement)}"` : "escape" });
    });
    return out.filter((x) => x.marker || x.kind === "modal");
  }, { reject: REJECT.source, close: CLOSE.source, accept: ACCEPT.source }).catch(() => [] as { marker: string; kind: "consent" | "modal"; label: string; how: string }[]);
  const done: Dismissed[] = [];
  for (const f of found) {
    if (f.marker) {
      const ok = await page.locator(`[data-qa-dismiss="${f.marker}"]`).first().click({ timeout: 1500 }).then(() => true, () => false);
      if (ok) done.push({ kind: f.kind, label: f.label, how: f.how });
    } else if (f.kind === "modal") {
      // Only real modal dialogs get Escape (a fixed header without a close button is not an overlay to dismiss).
      const isDialog = await page.locator("[role=dialog]:visible,[aria-modal=true]:visible,dialog[open]").count().catch(() => 0);
      if (isDialog) { await page.keyboard.press("Escape").catch(() => {}); done.push({ kind: "modal", label: f.label, how: "escape" }); }
    }
  }
  if (done.length) await page.waitForTimeout(200);
  return done;
}

/** observe = settle + dismiss overlays (twice: a banner can appear after the first one is closed). */
export async function observePage(page: Page): Promise<Observed> {
  const settledMs = await settle(page);
  const dismissed = [...await dismissOverlays(page)];
  if (dismissed.length) dismissed.push(...await dismissOverlays(page));
  return { url: page.url(), title: await page.title().catch(() => ""), dismissed, settledMs };
}
