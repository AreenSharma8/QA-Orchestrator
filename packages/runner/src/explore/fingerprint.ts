import crypto from "node:crypto";
import { pathPattern } from "@qa/core/catalog/inventory.ts";
import { normalizeRoute } from "@qa/core/coverage-graph.ts";
import type { Enumeration, Interactable } from "./enumerate.ts";

/**
 * A page STATE's fingerprint: its normalised URL plus the structure of what can be done there. Two observations with
 * the same fingerprint are the same node of the state graph.
 *
 * - URL: origin + path pattern (ids, numbers, uuids and long hashes collapse to `:id`) + the query's KEYS (values
 *   dropped, so ?q=shirt and ?q=shoe are one state; tracking keys such as utm_source are dropped); the #fragment is ignored.
 * - Structure: the set of the page's controls by role and accessible name (numbers masked, so "Cart (2)" and
 *   "Cart (3)" are the same control), with link paths. Text that is not a control (prices, counts, dates, news) does
 *   not take part, and neither do controls that only appear inside an opened menu or panel (`revealedBy`): those are
 *   part of the state, not a different one.
 */
/** The state's route (core/coverage-graph.ts): tracking parameters (utm_*, gclid, fbclid, ...) are dropped too. */
export function normUrl(u: string): string { return normalizeRoute(u); }

const mask = (s: string) => s.toLowerCase().replace(/\d+([.,:/-]\d+)*/g, "#").replace(/\s+/g, " ").trim().slice(0, 60);
const linkPath = (h?: string) => { if (!h) return ""; try { return pathPattern(new URL(h).pathname); } catch { return ""; } };

/** The structural part only: what a state offers, one line per kind of control, sorted (order and counts ignored). */
export function structureOf(elements: Interactable[]): string[] {
  return [...new Set(elements.filter((e) => !e.revealedBy).map((e) => `${e.frame ? "frame " : ""}${e.role}|${mask(e.name)}|${linkPath(e.href)}`))].sort();
}

export interface Fingerprint { id: string; url: string; structure: string[] }

export function fingerprint(e: Pick<Enumeration, "url" | "elements">): Fingerprint {
  const url = normUrl(e.url), structure = structureOf(e.elements);
  const id = `s${crypto.createHash("sha1").update(`${url}\n${structure.join("\n")}`).digest("hex").slice(0, 10)}`;
  return { id, url, structure };
}
