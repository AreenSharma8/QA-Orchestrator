import { createHash } from "node:crypto";
import type { FieldInfo, FormInfo, FormKind, Inventory, PageInfo } from "./types.ts";

/** Canonical JSON: keys sorted at every level, so the same structure always serialises (and hashes) identically. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as Record<string, unknown>).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Path without query/hash/trailing slash. */
export function normPath(p: string): string {
  const x = (p.split("#")[0].split("?")[0] || "/").replace(/\/+$/, "");
  return x === "" ? "/" : x;
}
/** Collapse id-like segments (Mongo ids, uuids, numbers, long hashes) so /product/abc123... and /product/def456... are one pattern. */
export function pathPattern(p: string): string {
  return normPath(p).split("/").map((seg) => (/^[0-9a-f]{24}$/i.test(seg) || /^[0-9a-f-]{32,36}$/i.test(seg) || /^\d+$/.test(seg) || (/\d/.test(seg) && /^[a-z0-9_-]{12,}$/i.test(seg)) ? ":id" : seg)).join("/");
}
export const slugOf = (p: string) => (normPath(p) === "/" ? "home" : normPath(p).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase());

// ---------------- field and form roles ----------------
const hay = (f: FieldInfo) => `${f.name} ${f.id} ${f.placeholder} ${f.label}`.toLowerCase();
export type FieldRole = "email" | "password" | "name" | "first_name" | "last_name" | "street" | "city" | "state" | "zipcode" | "country" | "phone" | "search" | "other";
export function fieldRole(f: FieldInfo): FieldRole {
  const h = hay(f);
  if (f.type === "password") return "password";
  if (f.type === "email" || /e-?mail/.test(h)) return "email";
  if (f.type === "search" || /search/.test(h)) return "search";
  if (/first\s*name|fname/.test(h)) return "first_name";
  if (/last\s*name|lname|surname/.test(h)) return "last_name";
  if (/street|address|addr/.test(h)) return "street";
  if (/city|town/.test(h)) return "city";
  if (/state|province|region/.test(h)) return "state";
  if (/zip|pin\s*code|postal|postcode|pincode/.test(h)) return "zipcode";
  if (/country/.test(h)) return "country";
  if (f.type === "tel" || /phone|mobile|contact\s*no/.test(h)) return "phone";
  if (/name/.test(h)) return "name";
  return "other";
}
export function classifyForm(fields: FieldInfo[], submitText = ""): FormKind {
  const roles = fields.map(fieldRole);
  const has = (r: FieldRole) => roles.includes(r);
  if (has("password") && has("name")) return "signup";
  if (has("password")) return "login";
  if (["street", "city", "zipcode", "state", "phone", "first_name"].filter((r) => has(r as FieldRole)).length >= 2) return "address";
  if (has("search")) return "search";
  if (fields.some((f) => f.tag === "textarea") && has("email")) return "contact";
  if (fields.length === 1 && has("email") && /subscribe|newsletter|join/i.test(submitText)) return "newsletter";
  return "other";
}

export function purposeOf(p: Pick<PageInfo, "path" | "h1" | "title" | "forms" | "requiresAuth">): string {
  const path = p.path.toLowerCase();
  if (p.requiresAuth) return "Requires login (redirects to the login page when logged out)";
  if (p.forms.some((f) => f.kind === "login")) return "Login / account access";
  if (p.forms.some((f) => f.kind === "signup")) return "Registration";
  if (/product|item/.test(path) && /:id|\/[0-9a-f]{12,}/i.test(pathPattern(path))) return "Product detail";
  if (/cart|basket|bag/.test(path)) return "Shopping cart";
  if (/checkout|place-?order/.test(path)) return "Checkout";
  if (/order/.test(path)) return "Order history";
  if (/collection|shop|product|catalog/.test(path)) return "Product listing";
  if (/about/.test(path)) return "About";
  if (/contact/.test(path)) return "Contact";
  if (path === "/") return "Home page";
  return `Page: ${p.h1 || p.title || path}`;
}

// ---------------- structure hash (what counts as a "relevant change") ----------------
/** Only structural facts go into the hash: no timestamps, screenshots, timings, product names, counts or dynamic text. */
export function structureOf(inv: Pick<Inventory, "pages" | "auth" | "shop">) {
  const field = (f: FieldInfo) => ({ role: fieldRole(f), type: f.type, required: f.required, placeholder: f.placeholder, name: f.name });
  const form = (f: FormInfo) => ({ kind: f.kind, fields: f.fields.map(field).sort((a, b) => canonical(a).localeCompare(canonical(b))), submit: f.submit?.text ?? "", revealed: !!f.revealedBy });
  const pages = inv.pages.map((p) => ({
    state: p.state, pattern: p.pattern, requiresAuth: p.requiresAuth, landed: pathPattern(p.landedPath), ok: p.status > 0 && p.status < 400, title: p.title,
    forms: p.forms.map(form).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    buttons: [...new Set(p.buttons.map((b) => b.text).filter((t) => t && t.length <= 40))].sort(),
    nav: [...new Set(p.navLinks.map((l) => pathPattern(l.href ?? "")))].sort(),
    selects: p.selects.map((s) => s.name || s.label).sort(), checkboxes: p.checkboxes.map((c) => c.name || c.label).sort(),
    hasProducts: p.productLinks.length > 0,
  })).sort((a, b) => `${a.state}${a.pattern}`.localeCompare(`${b.state}${b.pattern}`));
  const s = inv.shop;
  const shop = s ? { prefix: s.productLinkPrefix, variants: s.variants?.options.map((o) => o.text), addToCart: !!s.addToCart, cart: s.cartPath, checkout: s.checkoutPath, address: (s.addressFields ?? []).map(field), payment: (s.paymentOptions ?? []).map((o) => o.text).sort() } : null;
  const a = inv.auth;
  const auth = { loginPath: a.loginPath, login: a.login ? form(a.login) : null, signup: a.signup ? form(a.signup) : null, loginApi: a.loginApi, signupApi: a.signupApi };
  return { pages, auth, shop };
}
export const structureHash = (inv: Pick<Inventory, "pages" | "auth" | "shop">) => sha(canonical(structureOf(inv)));

/**
 * A page-state fingerprint: the state, its forms, buttons, selects and checkboxes, and the path patterns of EVERY link
 * on it (not just the navigation). Two pages with the same fingerprint offer exactly the same ways out, so exploring
 * the second one's links finds nothing new. Titles, headings and text are left out on purpose: /product/a and
 * /product/b, or two filters of one listing, are the same page state.
 */
export function stateFingerprint(p: Pick<PageInfo, "state" | "forms" | "buttons" | "links" | "navLinks" | "selects" | "checkboxes" | "requiresAuth" | "productLinks">): string {
  const field = (f: FieldInfo) => ({ role: fieldRole(f), type: f.type, name: f.name });
  return sha(canonical({
    state: p.state, auth: p.requiresAuth,
    forms: p.forms.map((f) => ({ kind: f.kind, fields: f.fields.map(field), submit: f.submit?.text ?? "" })).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    buttons: [...new Set(p.buttons.map((b) => b.text).filter((t) => t && t.length <= 40))].sort(),
    links: [...new Set([...p.navLinks, ...p.links].map((l) => pathPattern(l.href ?? "")))].sort(),
    selects: p.selects.map((s) => s.name || s.label).sort(), checkboxes: p.checkboxes.map((c) => c.name || c.label).sort(),
    products: p.productLinks.length > 0,
  })).slice(0, 16);
}
