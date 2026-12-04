import type { FrameLocator, Locator, Page } from "playwright";

/**
 * Self-healing locators for configured workflow steps (which name elements by CSS selector).
 *
 * When a selector works, what its element looks like is remembered (role, accessible name, label, text, test id,
 * placeholder). When the selector later matches nothing (the page changed), the element is looked for by that memory,
 * in order: role + name → label → text → test id → placeholder, and finally by the AI when a model is available. A
 * candidate counts only if it matches exactly one element. Every healing is reported as a finding marked "Needs Review"
 * (severity info, no score penalty) so a person updates the selector; the run itself carries on.
 */
export interface ElementMemory { role?: string; name?: string; label?: string; text?: string; testId?: string; placeholder?: string; tag?: string }
export type HealStrategy = "role" | "label" | "text" | "testid" | "placeholder" | "ai";
export interface Healing { selector: string; strategy: HealStrategy; found: string; where: string }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactI = (s: string) => new RegExp(`^\\s*${esc(s.trim())}\\s*$`, "i");

/** What the element at `loc` looks like, for later healing. */
export async function describeElement(loc: Locator): Promise<ElementMemory | undefined> {
  return loc.evaluate((el) => {
    const e = el as HTMLElement & { labels?: NodeListOf<HTMLLabelElement>; placeholder?: string; type?: string; value?: string };
    const tag = e.tagName.toLowerCase(), type = (e.getAttribute("type") ?? "").toLowerCase();
    const implicit: Record<string, string> = { button: "button", a: e.hasAttribute("href") ? "link" : "", select: "combobox", textarea: "textbox", h1: "heading", h2: "heading", h3: "heading" };
    const inputRole = tag === "input" ? (["button", "submit", "reset"].includes(type) ? "button" : type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : type === "search" ? "searchbox" : ["", "text", "email", "tel", "url", "password", "number"].includes(type) ? "textbox" : "") : "";
    const role = e.getAttribute("role") ?? (implicit[tag] || inputRole || undefined);
    const label = e.labels?.[0]?.innerText?.trim() || undefined;
    const text = (e.innerText ?? "").trim().replace(/\s+/g, " ").slice(0, 80) || undefined;
    const name = (e.getAttribute("aria-label") ?? label ?? text ?? (tag === "input" && ["button", "submit"].includes(type) ? e.value : undefined) ?? e.getAttribute("title") ?? undefined)?.trim().slice(0, 80) || undefined;
    return { tag, role: role || undefined, name, label, text: tag === "input" ? undefined : text, testId: e.getAttribute("data-testid") ?? e.getAttribute("data-test-id") ?? undefined, placeholder: e.getAttribute("placeholder") ?? undefined };
  }, undefined, { timeout: 3000 }).catch(() => undefined);
}

/** Hints read from the selector itself when nothing was remembered yet (#email, [name=q], [data-testid=x], text=...). */
export function hintsFromSelector(sel: string): ElementMemory {
  const m: ElementMemory = {};
  const attr = (a: string) => new RegExp(`\\[${a}\\s*=\\s*["']?([^"'\\]]+)["']?\\]`, "i").exec(sel)?.[1];
  m.testId = attr("data-testid") ?? attr("data-test-id");
  m.placeholder = attr("placeholder");
  const aria = attr("aria-label"); if (aria) { m.name = aria; m.label = aria; }
  const txt = /(?:^|\s)text=["']?([^"']+)["']?|:has-text\(["']([^"']+)["']\)/i.exec(sel); if (txt) m.text = (txt[1] ?? txt[2]).trim();
  const id = /#([A-Za-z][\w-]*)/.exec(sel)?.[1] ?? attr("name") ?? attr("id");
  if (id && !m.label) m.label = id.replace(/[-_]+/g, " "); // #email → a field labelled "email"
  return m;
}

type Root = Page | FrameLocator;
/** Candidate locators from a memory, strongest first. */
function candidates(root: Root, m: ElementMemory): [HealStrategy, Locator, string][] {
  const out: [HealStrategy, Locator, string][] = [];
  if (m.role && m.name) out.push(["role", root.getByRole(m.role as Parameters<Page["getByRole"]>[0], { name: exactI(m.name) }), `role=${m.role} name="${m.name}"`]);
  if (m.label) out.push(["label", root.getByLabel(exactI(m.label)), `label "${m.label}"`]);
  if (m.text) out.push(["text", root.getByText(exactI(m.text)), `text "${m.text}"`]);
  if (m.testId) out.push(["testid", root.getByTestId(m.testId), `test id "${m.testId}"`]);
  if (m.placeholder) out.push(["placeholder", root.getByPlaceholder(exactI(m.placeholder)), `placeholder "${m.placeholder}"`]);
  return out;
}

export interface HealOptions {
  memory: Record<string, ElementMemory>;
  onHeal: (h: Healing) => void;
  /** Last resort: asks a model which listed element matches the remembered one; returns its index or undefined. */
  ai?: (want: ElementMemory & { selector: string }, elements: string[]) => Promise<number | undefined>;
}
/**
 * The element for `selector`: the selector itself when it matches, otherwise a healed locator (reported), otherwise the
 * original locator (the step then fails as it always did). Remembers what a working selector's element looks like.
 */
export async function locate(page: Page, root: Root, selector: string, where: string, o: HealOptions): Promise<Locator> {
  const direct = root.locator(selector);
  if (await direct.count().catch(() => 0)) {
    const mem = await describeElement(direct.first());
    if (mem) o.memory[selector] = { ...o.memory[selector], ...Object.fromEntries(Object.entries(mem).filter(([, v]) => v)) };
    return direct.first();
  }
  const want = { ...hintsFromSelector(selector), ...o.memory[selector] };
  for (const [strategy, loc, found] of candidates(root, want)) {
    if ((await loc.count().catch(() => 0)) === 1) { o.onHeal({ selector, strategy, found, where }); return loc; }
  }
  if (o.ai && root === page) {
    const items = await page.locator("a, button, input, select, textarea, [role=button], [role=link]").evaluateAll((els) => els.slice(0, 80).map((e, i) => {
      (e as HTMLElement).setAttribute("data-qa-heal", String(i));
      const h = e as HTMLElement & { placeholder?: string };
      return `[${i}] <${e.tagName.toLowerCase()}> ${(h.innerText || h.getAttribute("aria-label") || h.placeholder || h.getAttribute("name") || "").trim().slice(0, 60)}`;
    })).catch(() => [] as string[]);
    const i = items.length ? await o.ai({ ...want, selector }, items).catch(() => undefined) : undefined;
    if (i !== undefined && i >= 0 && i < items.length) { o.onHeal({ selector, strategy: "ai", found: items[i], where }); return page.locator(`[data-qa-heal="${i}"]`); }
  }
  return direct.first();
}
