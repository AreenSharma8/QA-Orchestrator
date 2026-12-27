import fs from "node:fs";
import { writeSteady } from "@qa/core/files.ts";
import path from "node:path";

/**
 * API & backend without an API description: each endpoint's response shape is learnt from the calls the run captured
 * (the site's own host and its backend hosts only), and checked four ways:
 *  - consistent: two successful answers of one endpoint never give a field two types (a number here, a string there);
 *  - stable: compared with the shape learnt on the previous run, no field disappeared or changed type (to verify: it
 *    may be an intended change; the new shape becomes the reference for the next run);
 *  - media type: a JSON body is sent as JSON, and a body sent as JSON parses;
 *  - latency: for an endpoint that answers JSON (a real API, not a page prefetch) with 5 or more calls, at most one call
 *    is over four times the endpoint's median and over 2 s (one slow call among many is noise, not a finding).
 * The result (api-shapes.json) has the contract check's format, so the registry and the report treat it the same way.
 */
export type Shape = string | { arr: Shape } | { obj: Record<string, Shape> };
export interface ShapeCall { method: string; url: string; status: number; ms: number; mime?: string; contentType?: string; body?: string }
export interface ShapeAssertion { id: "consistent_shape" | "stable_shape" | "json_media_type" | "latency_outlier"; status: "PASSED" | "FAILED"; expected: string; actual: string }
export interface ShapeOp { operation: string; path: string; calls: number; shape?: Shape; assertions: ShapeAssertion[] }
export interface ShapeResult { ran: boolean; note: string; results: ShapeOp[] }

const ID_SEG = /\/(\d{2,}|[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9a-f]{24})(?=\/|$)/gi;
export const opOf = (method: string, url: string) => { const p = new URL(url).pathname.replace(ID_SEG, "/:id"); return { operation: `${method} ${p}`, path: p }; };

/** The shape of a JSON value: types of every field, arrays by the merged shape of their first 20 items, 4 levels deep. */
export function shapeOf(v: unknown, depth = 0): Shape {
  if (v === null) return "null";
  if (Array.isArray(v)) return { arr: v.slice(0, 20).map((x) => shapeOf(x, depth + 1)).reduce<Shape | undefined>((a, b) => (a === undefined ? b : merge(a, b).shape), undefined) ?? "unknown" };
  if (typeof v === "object") { if (depth >= 4) return "object"; const o: Record<string, Shape> = {}; for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 80)) o[k] = shapeOf(x, depth + 1); return { obj: o }; }
  return typeof v;
}
const kind = (s: Shape) => (typeof s === "string" ? s : "arr" in s ? "array" : "object");
/** Two shapes of one endpoint: the union, and the fields whose types clash (null and unknown clash with nothing). */
export function merge(a: Shape, b: Shape, at = ""): { shape: Shape; clashes: string[] } {
  if (a === "null" || a === "unknown") return { shape: b, clashes: [] };
  if (b === "null" || b === "unknown") return { shape: a, clashes: [] };
  if (kind(a) !== kind(b)) return { shape: a, clashes: [`${at || "(the whole answer)"}: ${kind(a)} and ${kind(b)}`] };
  if (typeof a === "string") return { shape: a, clashes: [] };
  if ("arr" in a && typeof b !== "string" && "arr" in b) { const m = merge(a.arr, b.arr, `${at}[]`); return { shape: { arr: m.shape }, clashes: m.clashes }; }
  if ("obj" in a && typeof b !== "string" && "obj" in b) {
    const o: Record<string, Shape> = { ...a.obj }, clashes: string[] = [];
    for (const [k, v] of Object.entries(b.obj)) { if (!(k in o)) { o[k] = v; continue; } const m = merge(o[k], v, at ? `${at}.${k}` : k); o[k] = m.shape; clashes.push(...m.clashes); }
    return { shape: { obj: o }, clashes };
  }
  return { shape: a, clashes: [] };
}
/** Fields of the previous shape that are gone or have another type now. */
export function drift(prev: Shape, now: Shape, at = ""): string[] {
  if (prev === "null" || now === "null" || prev === "unknown" || now === "unknown") return [];
  if (kind(prev) !== kind(now)) return [`${at || "(the whole answer)"} was ${kind(prev)}, now ${kind(now)}`];
  if (typeof prev !== "string" && typeof now !== "string") {
    if ("arr" in prev && "arr" in now) return drift(prev.arr, now.arr, `${at}[]`);
    if ("obj" in prev && "obj" in now) return Object.entries(prev.obj).flatMap(([k, v]) => (k in now.obj ? drift(v, now.obj[k], at ? `${at}.${k}` : k) : [`${at ? `${at}.` : ""}${k} is gone`]));
  }
  return [];
}

export const shapesFile = (outDir: string, host: string) => path.resolve(path.dirname(path.resolve(outDir)), "..", "page-ledger", `${host.replace(/^www\./, "").replace(/[^a-z0-9.-]+/gi, "_")}.api-shapes.json`);

export function analyseShapes(calls: ShapeCall[], previous: Record<string, Shape> = {}): ShapeResult {
  const by = new Map<string, { path: string; cs: ShapeCall[] }>();
  for (const c of calls) { let k; try { k = opOf(c.method, c.url); } catch { continue; } (by.get(k.operation) ?? by.set(k.operation, { path: k.path, cs: [] }).get(k.operation)!).cs.push(c); }
  const results: ShapeOp[] = [];
  for (const [operation, { path: p, cs }] of by) {
    const asserts: ShapeAssertion[] = [];
    let shape: Shape | undefined; const clashes: string[] = [], badMedia: string[] = [];
    for (const c of cs.filter((x) => x.status >= 200 && x.status < 300 && x.body)) {
      const ct = (c.contentType ?? c.mime ?? "").toLowerCase(), saysJson = /json/.test(ct);
      let v: unknown, parsed = false; try { v = JSON.parse(c.body!); parsed = typeof v === "object"; } catch { /* not JSON */ }
      if (parsed && !saysJson && !/javascript|text\/x-component/.test(ct)) badMedia.push(`JSON sent as "${ct || "no type"}"`);
      if (!parsed && saysJson && !/^\s*$/.test(c.body!)) badMedia.push(`"${ct}" but the body is not JSON`);
      if (!parsed) continue;
      const s = shapeOf(v);
      if (shape === undefined) shape = s; else { const m = merge(shape, s); shape = m.shape; clashes.push(...m.clashes); }
    }
    if (shape !== undefined) {
      const u = [...new Set(clashes)];
      asserts.push({ id: "consistent_shape", status: u.length ? "FAILED" : "PASSED", expected: "every answer gives each field one type", actual: u.length ? `fields with two types: ${u.slice(0, 5).join("; ")}` : "consistent" });
      if (previous[operation]) { const d = drift(previous[operation], shape); asserts.push({ id: "stable_shape", status: d.length ? "FAILED" : "PASSED", expected: "the same fields and types as on the previous run", actual: d.length ? d.slice(0, 6).join("; ") : "unchanged" }); }
    }
    if (badMedia.length) asserts.push({ id: "json_media_type", status: "FAILED", expected: "JSON answers are sent as application/json", actual: [...new Set(badMedia)].slice(0, 3).join("; ") });
    const ms = cs.map((c) => c.ms ?? 0).sort((a, b) => a - b);
    if (shape !== undefined && ms.length >= 5) {
      const med = ms[Math.floor(ms.length / 2)], limit = Math.max(2000, med * 4), slow = ms.filter((x) => x > limit);
      asserts.push({ id: "latency_outlier", status: slow.length >= 2 ? "FAILED" : "PASSED", expected: "at most one call over four times the median and over 2 s",
        actual: `${slow.length} of ${ms.length} calls over ${Math.round(limit)} ms (median ${Math.round(med)} ms, slowest ${Math.round(ms[ms.length - 1])} ms)` });
    }
    if (asserts.length) results.push({ operation, path: p, calls: cs.length, shape, assertions: asserts });
  }
  const failed = results.filter((r) => r.assertions.some((a) => a.status === "FAILED"));
  return { ran: results.length > 0, results,
    note: results.length ? `${results.length} endpoint(s) learnt from ${calls.length} call(s): ${failed.length} with a problem (${["consistent_shape", "stable_shape", "json_media_type", "latency_outlier"].map((id) => `${results.filter((r) => r.assertions.some((a) => a.id === id && a.status === "FAILED")).length} ${id.replace(/_/g, " ")}`).join(", ")})` : "no JSON answers from the site's own API were captured" };
}

/** Learns from this run's calls, checks them, saves the shapes for the next run and writes api-shapes.json. */
export function checkApiShapes(outDir: string, host: string, calls: ShapeCall[]): ShapeResult {
  const file = shapesFile(outDir, host);
  const prev = (() => { try { return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Shape>; } catch { return {}; } })();
  const r = analyseShapes(calls, prev);
  const next = { ...prev }; for (const x of r.results) if (x.shape !== undefined) next[x.operation] = x.shape;
  fs.mkdirSync(path.dirname(file), { recursive: true }); writeSteady(file, JSON.stringify(next));
  writeSteady(path.join(outDir, "api-shapes.json"), JSON.stringify(r, null, 2));
  return r;
}
