import { Ajv, type ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import { parse as parseYaml } from "yaml";

/**
 * API contract testing (spec 3.8): the site's API description (OpenAPI 3.x or Swagger 2, JSON or YAML) is matched to
 * the API calls the browser made during the run, and each call is checked against its operation:
 * - status_documented: the answer's status is one the operation documents (or a documented range / default);
 * - content_type: the answer's media type is one documented for that status;
 * - schema: the JSON body validates against the documented schema (ajv). NOT EVALUATED when the status is not
 *   documented, the body is not JSON, or no schema is given: never counted as passed or failed;
 * - auth_enforced (an active check, GET only): an operation that requires credentials, called again without them, must
 *   answer 401 or 403. A 2xx with data means anyone can read it.
 * Unsafe methods (POST, PUT, PATCH, DELETE) are never sent by this check; they are only judged from the calls the site
 * itself made. Operations nobody called are listed as not exercised. Endpoints the site called that the description
 * does not document are listed too (undocumented API).
 */
export type CheckStatus = "PASSED" | "FAILED" | "NOT_EVALUATED";
export interface ContractAssertion { id: string; status: CheckStatus; expected: string; actual: string }
export interface Operation { method: string; path: string; regex: RegExp; secured: boolean; responses: Record<string, { schema?: unknown; types: string[] }> }
export interface ContractSpec { title: string; version: string; basePath: string; operations: Operation[]; doc: Record<string, unknown> }
export interface Exchange { method: string; url: string; status: number; contentType?: string; body?: string }
export interface OperationResult { operation: string; method: string; path: string; secured: boolean; calls: number; assertions: ContractAssertion[] }
export interface ContractResult {
  source: string; title: string; version: string; operations: number; ran: boolean; note: string;
  results: OperationResult[]; notExercised: { operation: string; safe: boolean }[]; undocumented: string[];
}

const METHODS = ["get", "head", "post", "put", "patch", "delete", "options"];
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

/** Parses an OpenAPI 3.x / Swagger 2 description (JSON or YAML). Throws when it is neither. */
export function parseSpec(text: string): ContractSpec {
  const doc = (/^\s*[{[]/.test(text) ? JSON.parse(text) : parseYaml(text)) as Record<string, any>;
  if (!doc || typeof doc !== "object" || !(doc.openapi || doc.swagger) || typeof doc.paths !== "object") throw new Error("not an OpenAPI or Swagger description (no openapi/swagger version or no paths)");
  const swagger2 = !!doc.swagger;
  let basePath = swagger2 ? String(doc.basePath ?? "") : "";
  if (!swagger2) { const s = doc.servers?.[0]?.url; if (typeof s === "string") { try { basePath = new URL(s, "http://x").pathname; } catch { /* relative or templated */ } } }
  basePath = basePath.replace(/\/$/, "");
  const globalSecured = Array.isArray(doc.security) && doc.security.length > 0 && !doc.security.some((r: object) => !Object.keys(r).length);
  const operations: Operation[] = [];
  for (const [p, item] of Object.entries(doc.paths as Record<string, Record<string, any>>)) for (const m of METHODS) {
    const op = item?.[m]; if (!op) continue;
    const sec = Array.isArray(op.security) ? op.security.length > 0 && !op.security.some((r: object) => !Object.keys(r).length) : globalSecured;
    const responses: Operation["responses"] = {};
    for (const [code, r] of Object.entries((op.responses ?? {}) as Record<string, any>)) {
      const res = r?.$ref ? resolveRef(doc, r.$ref) : r;
      if (swagger2) responses[code] = { schema: res?.schema, types: op.produces ?? doc.produces ?? [] };
      else { const content = (res?.content ?? {}) as Record<string, { schema?: unknown }>; const types = Object.keys(content); responses[code] = { schema: types.map((t) => content[t].schema).find(Boolean), types }; }
    }
    const full = `${basePath}${p}`;
    operations.push({ method: m.toUpperCase(), path: full, secured: sec, responses,
      regex: new RegExp(`^${full.split(/(\{[^}]+\})/).map((seg) => (/^\{.+\}$/.test(seg) ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("")}/?$`) });
  }
  // Literal paths first: /users/me must win over /users/{id}.
  operations.sort((a, b) => (a.path.match(/\{/g)?.length ?? 0) - (b.path.match(/\{/g)?.length ?? 0) || b.path.length - a.path.length);
  return { title: String(doc.info?.title ?? "API"), version: String(doc.info?.version ?? ""), basePath, operations, doc };
}
function resolveRef(doc: Record<string, any>, ref: string): any {
  if (!ref.startsWith("#/")) return undefined;
  return ref.slice(2).split("/").reduce((o, k) => o?.[k.replace(/~1/g, "/").replace(/~0/g, "~")], doc as any);
}
export function matchOperation(spec: ContractSpec, method: string, pathname: string): Operation | undefined {
  return spec.operations.find((o) => o.method === method.toUpperCase() && o.regex.test(pathname));
}

/** OpenAPI schema → JSON Schema for ajv: `nullable` becomes a null type, local $refs point into the description. */
function toJsonSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toJsonSchema);
  if (!s || typeof s !== "object") return s;
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string") o.$ref = v.startsWith("#/") ? `api-description${v}` : v;
    else if (k === "nullable" || k === "example" || k === "xml" || k === "discriminator" || k === "externalDocs" || k.startsWith("x-")) continue;
    else o[k] = toJsonSchema(v);
  }
  if ((s as { nullable?: boolean }).nullable && typeof o.type === "string") o.type = [o.type, "null"];
  return o;
}
const addFormats = ((addFormatsModule as unknown as { default?: unknown }).default ?? addFormatsModule) as (a: Ajv) => void;
function validatorFor(spec: ContractSpec) {
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: true });
  addFormats(ajv);
  ajv.addSchema(toJsonSchema(spec.doc) as object, "api-description");
  const cache = new Map<unknown, ValidateFunction | Error>();
  return (schema: unknown): ValidateFunction | Error => {
    if (!cache.has(schema)) { try { cache.set(schema, ajv.compile(toJsonSchema(schema) as object)); } catch (e) { cache.set(schema, e as Error); } }
    return cache.get(schema)!;
  };
}
const responseFor = (op: Operation, status: number) => op.responses[String(status)] ?? op.responses[`${String(status)[0]}XX`] ?? op.responses[`${String(status)[0]}xx`] ?? op.responses.default;

/** The contract assertions of one observed call. */
export function checkExchange(spec: ContractSpec, op: Operation, x: Exchange, validate = validatorFor(spec)): ContractAssertion[] {
  const documented = Object.keys(op.responses), r = responseFor(op, x.status);
  const out: ContractAssertion[] = [{ id: "status_documented", status: r ? "PASSED" : "FAILED", expected: `a documented status (${documented.join(", ") || "none documented"})`, actual: `HTTP ${x.status}` }];
  const mt = (x.contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!r) { out.push({ id: "content_type", status: "NOT_EVALUATED", expected: "a documented media type", actual: "the status is not documented" }, { id: "schema", status: "NOT_EVALUATED", expected: "the documented schema", actual: "the status is not documented" }); return out; }
  out.push(r.types.length && mt ? { id: "content_type", status: r.types.some((t) => t.toLowerCase() === mt || (t.endsWith("/*") && mt.startsWith(t.slice(0, -1)))) ? "PASSED" : "FAILED", expected: r.types.join(" or "), actual: mt }
    : { id: "content_type", status: "NOT_EVALUATED", expected: r.types.join(" or ") || "not documented", actual: mt || "no content type" });
  let body: unknown; let json = false;
  if (x.body !== undefined && /json/.test(mt)) { try { body = JSON.parse(x.body); json = true; } catch { /* not JSON */ } }
  if (!r.schema) out.push({ id: "schema", status: "NOT_EVALUATED", expected: "the documented schema", actual: "no schema is documented for this status" });
  else if (!json) out.push({ id: "schema", status: "NOT_EVALUATED", expected: "a JSON body matching the documented schema", actual: x.body === undefined ? "the body was not captured" : "the body is not JSON" });
  else {
    const v = validate(r.schema);
    if (v instanceof Error) out.push({ id: "schema", status: "NOT_EVALUATED", expected: "the documented schema", actual: `the schema could not be compiled (${v.message.slice(0, 120)})` });
    else { const ok = v(body); out.push({ id: "schema", status: ok ? "PASSED" : "FAILED", expected: "the body matches the documented schema", actual: ok ? "matches" : (v.errors ?? []).slice(0, 3).map((e) => `${e.instancePath || "(body)"} ${e.message}`).join("; ") }); }
  }
  return out;
}

/** All observed calls of the site, matched to the description; repeated failures of one operation are kept once. */
export function evaluate(spec: ContractSpec, source: string, calls: Exchange[], host: string, also: string[] = []): ContractResult {
  const site = host.replace(/^www\./, ""), validate = validatorFor(spec);
  // The site's own calls: its host, its subdomains, and its backend on another address (core/triage.ts backendHosts).
  const own = (u: URL) => u.hostname.replace(/^www\./, "") === site || u.hostname.endsWith(`.${site}`) || also.includes(u.hostname.toLowerCase());
  const by = new Map<Operation, OperationResult>(), undocumented = new Set<string>();
  for (const x of calls) {
    let u: URL; try { u = new URL(x.url); } catch { continue; }
    if (!own(u) || !x.status) continue;
    const op = matchOperation(spec, x.method, u.pathname);
    if (!op) { if (!/\.(js|css|png|jpe?g|svg|webp|woff2?|ico|map)$/i.test(u.pathname)) undocumented.add(`${x.method} ${u.pathname.replace(/\/\d+(?=\/|$)/g, "/{id}")}`); continue; }
    const res = by.get(op) ?? { operation: `${op.method} ${op.path}`, method: op.method, path: op.path, secured: op.secured, calls: 0, assertions: [] };
    res.calls++;
    for (const a of checkExchange(spec, op, x, validate)) {
      const same = res.assertions.find((b) => b.id === a.id);
      if (!same) res.assertions.push(a);
      else if (same.status !== "FAILED" && a.status === "FAILED") Object.assign(same, a); // one failing call fails the operation
      else if (same.status === "NOT_EVALUATED" && a.status === "PASSED") Object.assign(same, a);
    }
    by.set(op, res);
  }
  const results = [...by.values()];
  return { source, title: spec.title, version: spec.version, operations: spec.operations.length, ran: true, note: `${results.length} of ${spec.operations.length} documented operation(s) exercised by the run`,
    results, notExercised: spec.operations.filter((o) => !by.has(o)).map((o) => ({ operation: `${o.method} ${o.path}`, safe: SAFE.has(o.method) })), undocumented: [...undocumented].sort().slice(0, 50) };
}

/**
 * The active check: each secured GET operation the run called is called once more WITHOUT credentials (no cookies, no
 * Authorization header), at the URL the site itself used. 401/403 passes; 2xx with a body fails. At most `max` calls.
 */
export async function probeAuth(r: ContractResult, calls: Exchange[], host: string, o: { max?: number; fetchImpl?: typeof fetch; spec: ContractSpec; also?: string[] } ): Promise<void> {
  const f = o.fetchImpl ?? fetch, site = host.replace(/^www\./, ""), also = o.also ?? [];
  let n = 0;
  for (const res of r.results.filter((x) => x.secured && x.method === "GET")) {
    if (n >= (o.max ?? 20)) break;
    const call = calls.find((c) => { try { const u = new URL(c.url); return (u.hostname.replace(/^www\./, "") === site || u.hostname.endsWith(`.${site}`) || also.includes(u.hostname.toLowerCase())) && c.method === "GET" && matchOperation(o.spec, "GET", u.pathname)?.path === res.path; } catch { return false; } });
    if (!call) continue;
    n++;
    const st = await f(call.url, { method: "GET", redirect: "manual", credentials: "omit", headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) }).then(async (x) => ({ status: x.status, len: (await x.text().catch(() => "")).length }), () => undefined);
    res.assertions.push(!st ? { id: "auth_enforced", status: "NOT_EVALUATED", expected: "401 or 403 without credentials", actual: "the call did not get an answer" }
      : { id: "auth_enforced", status: st.status === 401 || st.status === 403 ? "PASSED" : st.status >= 200 && st.status < 300 && st.len > 2 ? "FAILED" : "NOT_EVALUATED", expected: "401 or 403 without credentials", actual: `HTTP ${st.status}${st.status < 300 ? ` with ${st.len} bytes` : st.status < 400 ? " (a redirect, likely to sign-in)" : ""}` });
  }
}

/** Well-known places an API description is published. Tried in order with GET; the first that parses wins. */
export const SPEC_PATHS = ["/openapi.json", "/openapi.yaml", "/swagger.json", "/v3/api-docs", "/api-docs", "/api/openapi.json", "/api/swagger.json", "/api-docs.json", "/swagger/v1/swagger.json"];
export async function discoverSpec(origin: string, o: { fetchImpl?: typeof fetch; given?: string } = {}): Promise<{ spec?: ContractSpec; source: string; note: string }> {
  const f = o.fetchImpl ?? fetch;
  const tryText = async (url: string) => { const r = await f(url, { redirect: "follow", headers: { accept: "application/json, application/yaml, */*" }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined); return r && r.ok ? r.text().catch(() => undefined) : undefined; };
  if (o.given) {
    const text = /^https?:\/\//i.test(o.given.trim()) ? await tryText(o.given.trim()) : o.given;
    if (!text) return { source: o.given.slice(0, 200), note: "the API description given for this project could not be fetched" };
    try { return { spec: parseSpec(text), source: /^https?:/i.test(o.given.trim()) ? o.given.trim() : "the description given for this project", note: "" }; }
    catch (e) { return { source: o.given.slice(0, 200), note: `the API description given could not be read: ${(e as Error).message}` }; }
  }
  for (const p of SPEC_PATHS) {
    const url = new URL(p, origin).toString(), text = await tryText(url);
    if (!text) continue;
    try { return { spec: parseSpec(text), source: url, note: "" }; } catch { /* not a description: keep looking */ }
  }
  return { source: "", note: `no API description was given and none was found at ${SPEC_PATHS.join(", ")}` };
}
