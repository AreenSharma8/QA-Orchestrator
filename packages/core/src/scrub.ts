import { redact } from "./redact.ts";

/** Removes test credentials and session material from captured traffic before anything is stored or streamed. */
export const SENSITIVE_HEADERS = new Set(["authorization", "cookie", "set-cookie", "proxy-authorization", "x-api-key", "x-auth-token", "x-csrf-token"]);
const JSON_KEYS = /("(?:password|passwd|pass|pwd|token|access_?token|refresh_?token|id_?token|secret|api_?key|otp|cvv|card_?number)"\s*:\s*)"[^"]*"/gi;
// A form value ends at the next field (&) or at whitespace: a URL inside a longer text must not take the rest with it.
const FORM_KEYS = /(^|[&?])((?:password|passwd|pwd|token|otp|cvv)=)[^&\s]*/gi;

export function scrubText(s: string | undefined, secrets: string[]): string | undefined {
  if (s === undefined || s === null) return s;
  let out = redact(String(s)).replace(JSON_KEYS, '$1"[redacted]"').replace(FORM_KEYS, "$1$2[redacted]");
  for (const v of secrets) {
    if (!v || v.length < 4) continue;
    for (const form of new Set([v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v)])) out = out.split(form).join("[redacted]");
  }
  return out;
}
export function scrubHeaders(h: Record<string, string> | undefined, secrets: string[]): Record<string, string> | undefined {
  if (!h) return h;
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SENSITIVE_HEADERS.has(k.toLowerCase()) ? "[redacted]" : scrubText(v, secrets)!]));
}

interface HarNV { name: string; value: string }
interface HarEntry { request: { url: string; headers: HarNV[]; cookies?: unknown[]; queryString?: HarNV[]; postData?: { text?: string; params?: HarNV[] } }; response: { headers: HarNV[]; cookies?: unknown[]; content?: { text?: string; encoding?: string } } }
/** Scrubs a Playwright HAR in place: sensitive headers, cookies, secrets in URLs, bodies and form params. */
export function scrubHar(har: { log: { entries: HarEntry[] } }, secrets: string[]) {
  const nv = (list: HarNV[] | undefined) => (list ?? []).map((x) => ({ ...x, value: SENSITIVE_HEADERS.has(x.name.toLowerCase()) ? "[redacted]" : scrubText(x.value, secrets)! }));
  for (const e of har.log.entries) {
    e.request.url = scrubText(e.request.url, secrets)!;
    e.request.headers = nv(e.request.headers); e.request.cookies = []; e.request.queryString = nv(e.request.queryString);
    if (e.request.postData) { e.request.postData.text = scrubText(e.request.postData.text, secrets); if (e.request.postData.params) e.request.postData.params = nv(e.request.postData.params); }
    e.response.headers = nv(e.response.headers); e.response.cookies = [];
    if (e.response.content?.text && e.response.content.encoding !== "base64") e.response.content.text = scrubText(e.response.content.text, secrets);
  }
  return har;
}
