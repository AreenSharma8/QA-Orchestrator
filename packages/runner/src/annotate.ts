import type { ElementHandle, Page } from "playwright";

/**
 * Annotated evidence (blueprint State D): a red banner naming the defect, a red ring around each element involved and
 * a red arrow pointing at the first one, so the bug is found at a glance; then the screenshot, and the overlay is
 * removed so the page is unchanged for the rest of the run. Elements may be handles or page boxes (CSS pixels of the
 * viewport). The first element is scrolled into view.
 */
export const OVERLAY_ID = "__qa_annotation__";
type Box = { x: number; y: number; width: number; height: number };

export async function annotatedScreenshot(page: Page, file: string, label: string, target?: ElementHandle | null | (ElementHandle | Box)[]): Promise<{ highlighted: boolean }> {
  const list = Array.isArray(target) ? target : target ? [target] : [];
  const boxes: Box[] = [];
  for (const [i, t] of list.slice(0, 6).entries()) {
    if ("x" in t && "width" in t) { boxes.push(t as Box); continue; }
    try {
      const h = t as ElementHandle;
      if (!(await h.evaluate((el) => el.isConnected))) continue;
      if (i === 0) await h.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      const b = await h.boundingBox(); if (b && b.width > 0 && b.height > 0) boxes.push(b);
    } catch { /* gone */ }
  }
  await page.evaluate(({ id, label, boxes }) => {
    document.getElementById(id)?.remove();
    const root = document.createElement("div");
    root.id = id;
    root.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;font:600 13px/1.35 system-ui,Segoe UI,sans-serif";
    const banner = document.createElement("div");
    banner.textContent = `QA defect: ${label}`;
    banner.style.cssText = "position:absolute;left:8px;right:8px;top:8px;background:#EF4444;color:#fff;padding:6px 10px;border-radius:6px;box-shadow:0 2px 10px rgba(0,0,0,.35);white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
    root.appendChild(banner);
    const W = innerWidth, H = innerHeight;
    for (const b of boxes) {
      // A ring (an ellipse around the element, a little larger than it) in strong red with a soft halo.
      const padX = Math.max(10, b.width * 0.12), padY = Math.max(10, b.height * 0.25), r = document.createElement("div");
      r.style.cssText = `position:absolute;left:${b.x - padX}px;top:${b.y - padY}px;width:${b.width + padX * 2}px;height:${b.height + padY * 2}px;border:4px solid #EF4444;border-radius:50%;box-shadow:0 0 0 5px rgba(239,68,68,.25)`;
      root.appendChild(r);
    }
    if (boxes.length) {
      // A red arrow from open space towards the first element.
      const b = boxes[0], cx = b.x + b.width / 2, cy = b.y + b.height / 2;
      const fromX = cx > W / 2 ? Math.max(20, b.x - 140) : Math.min(W - 20, b.x + b.width + 140);
      const fromY = cy > H / 2 ? Math.max(60, b.y - 110) : Math.min(H - 20, b.y + b.height + 110);
      const toX = cx + (fromX < cx ? -b.width / 2 - 14 : b.width / 2 + 14) * 0.9, toY = cy + (fromY < cy ? -b.height / 2 - 14 : b.height / 2 + 14) * 0.9;
      const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg");
      svg.setAttribute("width", String(W)); svg.setAttribute("height", String(H)); svg.setAttribute("style", "position:absolute;left:0;top:0");
      svg.innerHTML = `<defs><marker id="qa-arrow" markerWidth="12" markerHeight="12" refX="9" refY="6" orient="auto"><path d="M0,0 L12,6 L0,12 z" fill="#EF4444"/></marker></defs>
        <line x1="${fromX}" y1="${fromY}" x2="${toX}" y2="${toY}" stroke="#fff" stroke-width="9" stroke-linecap="round"/>
        <line x1="${fromX}" y1="${fromY}" x2="${toX}" y2="${toY}" stroke="#EF4444" stroke-width="5" stroke-linecap="round" marker-end="url(#qa-arrow)"/>`;
      root.appendChild(svg);
    }
    document.documentElement.appendChild(root);
  }, { id: OVERLAY_ID, label: label.slice(0, 160), boxes }).catch(() => {});
  await page.screenshot({ path: file }).catch(() => {});
  await page.evaluate((id) => document.getElementById(id)?.remove(), OVERLAY_ID).catch(() => {});
  return { highlighted: boxes.length > 0 };
}

/** Visible error UI (alerts, error toasts, inline error messages) the user would actually see. */
export async function findErrorUi(page: Page): Promise<{ text: string; handle: ElementHandle } | undefined> {
  const handle = await page.evaluateHandle(() => {
    const ERR = /\b(error|failed|failure|something went wrong|try again|not found|invalid|unable to|timed? ?out|could not|couldn't)\b/i;
    const sel = '[role="alert"], [aria-live="assertive"], .Toastify__toast--error, .toast-error, .alert-danger, .alert-error, .error, .error-message, [class*="error" i], [class*="danger" i]';
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
      if (el.closest("#__qa_annotation__")) continue;
      const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
      const text = (el.innerText || "").trim();
      if (r.width < 4 || r.height < 4 || cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
      if (!text || text.length > 300 || !ERR.test(text)) continue;
      if (el.tagName === "INPUT" || el.tagName === "LABEL") continue;
      return el;
    }
    return null;
  }).catch(() => null);
  const el = handle?.asElement();
  if (!el) { await handle?.dispose().catch(() => {}); return undefined; }
  const text = ((await el.innerText().catch(() => "")) || "").trim().replace(/\s+/g, " ").slice(0, 200);
  return { text, handle: el as ElementHandle };
}
