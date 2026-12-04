import type { ElementHandle, Page } from "playwright";

/**
 * Annotated evidence (blueprint State D): draws a red box around the element involved and a red banner naming the
 * defect, takes the screenshot, then removes the overlay so the page is unchanged for the rest of the run.
 */
export const OVERLAY_ID = "__qa_annotation__";

export async function annotatedScreenshot(page: Page, file: string, label: string, target?: ElementHandle | null): Promise<{ highlighted: boolean }> {
  let box: { x: number; y: number; width: number; height: number } | null = null;
  if (target) {
    try {
      if (await target.evaluate((el) => el.isConnected)) {
        await target.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        box = await target.boundingBox();
      }
    } catch { box = null; }
  }
  await page.evaluate(({ id, label, box }) => {
    document.getElementById(id)?.remove();
    const root = document.createElement("div");
    root.id = id;
    root.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;font:600 13px/1.35 system-ui,Segoe UI,sans-serif";
    const banner = document.createElement("div");
    banner.textContent = `QA defect: ${label}`;
    banner.style.cssText = "position:absolute;left:8px;right:8px;top:8px;background:#EF4444;color:#fff;padding:6px 10px;border-radius:6px;box-shadow:0 2px 10px rgba(0,0,0,.35);white-space:nowrap;overflow:hidden;text-overflow:ellipsis";
    root.appendChild(banner);
    if (box && box.width > 0 && box.height > 0) {
      const pad = 4, r = document.createElement("div");
      r.style.cssText = `position:absolute;left:${box.x - pad}px;top:${box.y - pad}px;width:${box.width + pad * 2}px;height:${box.height + pad * 2}px;border:3px solid #EF4444;border-radius:6px;box-shadow:0 0 0 4px rgba(239,68,68,.25)`;
      root.appendChild(r);
    }
    document.documentElement.appendChild(root);
  }, { id: OVERLAY_ID, label: label.slice(0, 160), box }).catch(() => {});
  await page.screenshot({ path: file }).catch(() => {});
  await page.evaluate((id) => document.getElementById(id)?.remove(), OVERLAY_ID).catch(() => {});
  return { highlighted: !!box };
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
