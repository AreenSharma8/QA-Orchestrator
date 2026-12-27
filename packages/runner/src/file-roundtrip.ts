import type { BrowserContext, Page } from "playwright";
import { randomBytes } from "node:crypto";

/**
 * Upload and download (gap 5, Functional module). Through the site's own upload form, with the owner's upload approval:
 *
 *  - integrity: a small text file is sent, found in the answer, downloaded again, and compared byte for byte;
 *  - wrong type: when the field's `accept` list is for pictures, a file with a disguised HTML body is sent. If it is
 *    stored and served back with an HTML content type, a visitor's file would run as a page (upload XSS): a high finding;
 *  - size: a larger file is sent. A server error is a finding; silently storing it is noted (a limit may be intended);
 *  - cleanup: each file carries the run's tag, and the run removes the ones it can through the site's own delete control.
 *
 * This WRITES: files stay on the site. It runs only with a current upload approval for this exact origin.
 */

export interface UploadApproval { origin: string; approvedBy: string; expiresAt: string }

/** Whether an upload approval covers this run's site right now. Pure. */
export function uploadAllowed(a: UploadApproval | undefined, target: string, now = Date.now()): { ok: boolean; why: string } {
  if (!a) return { ok: false, why: "not run: no upload approval in the plan (the owner must approve test uploads for this site in the setup)" };
  let origin: string; try { origin = new URL(target).origin; } catch { return { ok: false, why: "not run: the site address is not valid" }; }
  if (a.origin !== origin) return { ok: false, why: `not run: the upload approval is for ${a.origin}, not ${origin}` };
  if (!(Date.parse(a.expiresAt) > now)) return { ok: false, why: "not run: the upload approval has expired" };
  return { ok: true, why: `approved by ${a.approvedBy} until ${a.expiresAt}` };
}

export type ProbeKind = "integrity" | "wrong_type" | "oversize";
export interface UploadProblem { kind: ProbeKind | "server_error"; title: string; detail: string; severity: "high" | "medium" | "low" }
export interface RoundTripResult {
  page: string; probes: number; problems: UploadProblem[]; note: string;
  files: { name: string; kind: ProbeKind; status: number | undefined; stored: boolean }[];
}

/** The content type a downloaded file came back as (pure). */
export function judgeWrongType(o: { page: string; fileName: string; status: number | undefined; stored: boolean; downloadType: string }): UploadProblem | undefined {
  if (!o.stored) return undefined;
  if (/text\/html|application\/xhtml|image\/svg\+xml/i.test(o.downloadType))
    return { kind: "wrong_type", severity: "high", title: `Upload field accepts an HTML file and serves it as a page on ${o.page}`,
      detail: `A picture field on ${o.page} accepted a file with an HTML body (${o.fileName}); it is served back as ${o.downloadType}. A visitor's uploaded file would run as a page in other visitors' browsers (stored cross-site scripting through upload).\nExpected: the file is refused, or served as a download (not HTML)\nGot: stored and served as ${o.downloadType}` };
  return undefined;
}

/** Pure judge of one integrity probe. */
export function judgeIntegrity(o: { page: string; fileName: string; status: number | undefined; downloaded: "same" | "different" | "no_link" | "not_fetched" }): UploadProblem | undefined {
  if (o.downloaded === "different") return { kind: "integrity", severity: "high", title: `Downloaded file differs from the uploaded one on ${o.page}`,
    detail: `${o.fileName} was sent to ${o.page} and a download link for it returned different bytes.\nExpected: the file comes back unchanged\nGot: different content` };
  return undefined;
}

/** Pure judge of the server's answer to any probe. */
export function judgeStatus(o: { page: string; kind: ProbeKind; status: number | undefined }): UploadProblem | undefined {
  if (o.status !== undefined && o.status >= 500) return { kind: "server_error", severity: o.kind === "oversize" ? "medium" : "high",
    title: `Upload of a ${o.kind.replace("_", " ")} file caused a server error on ${o.page}`,
    detail: `Sending a ${o.kind.replace("_", " ")} file to ${o.page} answered HTTP ${o.status}.\nExpected: the file is saved or refused with a message\nGot: a server error` };
  return undefined;
}

/** Sends one file through the page's first upload form, reads the answer, and (when a link is found) downloads it. */
async function sendFile(page: Page, url: string, origin: string, file: { name: string; mimeType: string; buffer: Buffer }, timeoutMs: number): Promise<{ status: number | undefined; stored: boolean; body: string; downloaded: "same" | "different" | "no_link" | "not_fetched"; downloadType: string }> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
  const input = page.locator('form input[type="file"]').filter({ visible: true }).first();
  if (!(await input.count())) return { status: undefined, stored: false, body: "", downloaded: "no_link", downloadType: "" };
  await input.setInputFiles(file);
  const form = input.locator("xpath=ancestor::form[1]");
  const submit = form.locator('button[type="submit"], input[type="submit"], button:not([type])').first();
  if (!(await submit.count())) return { status: undefined, stored: false, body: "", downloaded: "no_link", downloadType: "" };
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() !== "GET", { timeout: timeoutMs }).catch(() => undefined),
    submit.click({ timeout: 5_000 }).catch(() => undefined),
  ]);
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
  const body = await page.content().catch(() => "");
  const findLink = () => page.$$eval("a[href], img[src]", (els, n) => (els as (HTMLAnchorElement | HTMLImageElement)[]).map((e) => (e as HTMLAnchorElement).href || (e as HTMLImageElement).src).find((h) => h && h.includes(n)) ?? "", file.name).catch(() => "");
  let link = await findLink();
  // The answer page often does not list the file; the form's own page (a gallery or list) usually does.
  let stored = body.includes(file.name) || !!link;
  if (!link) { await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 }).catch(() => {}); link = await findLink(); if (link) stored = true; }
  let downloaded: "same" | "different" | "no_link" | "not_fetched" = "no_link", downloadType = "";
  if (link) {
    try {
      const u = new URL(link);
      if (u.origin !== origin) downloaded = "not_fetched";
      else { const r = await page.request.get(u.toString(), { timeout: 15_000 }); downloadType = r.headers()["content-type"] ?? ""; downloaded = Buffer.from(await r.body()).equals(file.buffer) ? "same" : "different"; }
    } catch { downloaded = "not_fetched"; }
  }
  return { status: resp?.status(), stored, body, downloaded, downloadType };
}

/** Runs the upload probes on one page's first upload form. */
export async function roundTrip(page: Page, o: { url: string; origin: string; timeoutMs?: number; tag?: string }): Promise<RoundTripResult | undefined> {
  await page.goto(o.url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
  const input = page.locator('form input[type="file"]').filter({ visible: true }).first();
  if (!(await input.count())) return undefined;
  const accept = ((await input.getAttribute("accept")) ?? "").toLowerCase();
  const picturesOnly = /image\//.test(accept) || /\.(png|jpe?g|gif|webp)/.test(accept);
  const tag = o.tag ?? `qaup-${Date.now().toString(36)}`;
  const path = new URL(o.url, o.origin).pathname + new URL(o.url, o.origin).search;
  const timeout = o.timeoutMs ?? 20_000;
  const problems: UploadProblem[] = [], files: RoundTripResult["files"] = [];
  let probes = 0;

  // 1) Integrity: a small text file, downloaded and compared byte for byte.
  const intName = `${tag}-ok.txt`, intBuf = Buffer.from(`QA upload ${intName}\n${randomBytes(256).toString("hex")}\n`);
  const r1 = await sendFile(page, o.url, o.origin, { name: intName, mimeType: "text/plain", buffer: intBuf }, timeout); probes++;
  files.push({ name: intName, kind: "integrity", status: r1.status, stored: r1.stored });
  for (const p of [judgeStatus({ page: path, kind: "integrity", status: r1.status }), judgeIntegrity({ page: path, fileName: intName, status: r1.status, downloaded: r1.downloaded })]) if (p) problems.push(p);

  // 2) Wrong type: only when the field says it is for pictures. An HTML body with a picture-looking name.
  if (picturesOnly) {
    const wtName = `${tag}-x.png`, wtBuf = Buffer.from(`<!doctype html><script>/* ${tag} */</script><h1>${tag}</h1>`);
    const r2 = await sendFile(page, o.url, o.origin, { name: wtName, mimeType: "image/png", buffer: wtBuf }, timeout); probes++;
    files.push({ name: wtName, kind: "wrong_type", status: r2.status, stored: r2.stored });
    for (const p of [judgeStatus({ page: path, kind: "wrong_type", status: r2.status }), judgeWrongType({ page: path, fileName: wtName, status: r2.status, stored: r2.stored, downloadType: r2.downloadType })]) if (p) problems.push(p);
  }

  // 3) Size: a larger file (~8 MB). A server error is a finding; storing it is noted as low (a limit may be intended).
  const bigName = `${tag}-big.txt`, bigBuf = Buffer.alloc(8 * 1024 * 1024, 65); Buffer.from(bigName).copy(bigBuf);
  const r3 = await sendFile(page, o.url, o.origin, { name: bigName, mimeType: "text/plain", buffer: bigBuf }, Math.max(timeout, 30_000)); probes++;
  files.push({ name: bigName, kind: "oversize", status: r3.status, stored: r3.stored });
  const se = judgeStatus({ page: path, kind: "oversize", status: r3.status });
  if (se) problems.push(se);
  else if (r3.stored && r3.status !== undefined && r3.status < 400) problems.push({ kind: "oversize", severity: "low", title: `No size limit seen on the upload at ${path}`, detail: `An 8 MB file was accepted (HTTP ${r3.status}).\nExpected: a size limit if large files are not wanted\nGot: the large file was stored. This may be intended; confirm the limit you want.` });

  return { page: path, probes, problems, files, note: `${probes} file(s) sent; ${problems.length} problem(s)${picturesOnly ? "; a wrong-type file was tried (picture field)" : ""}` };
}

/** Removes the uploaded files the run can, through the site's own delete control (reuses the tag). */
export async function removeUploads(ctx: BrowserContext, pages: string[], names: string[]): Promise<{ name: string; removed: boolean; note: string }[]> {
  const out: { name: string; removed: boolean; note: string }[] = [];
  const page = await ctx.newPage();
  try {
    for (const name of names) {
      let done = false;
      for (const url of pages) {
        if (done) break;
        if (!(await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12_000 }).then(() => true, () => false))) continue;
        const item = page.locator("li, tr, article, figure, div").filter({ hasText: name }).last();
        const byLink = page.locator(`a[href*="${name}"], img[src*="${name}"]`).first();
        if (!(await item.count()) && !(await byLink.count())) continue;
        const del = (await item.count() ? item : page).locator('button, input[type="submit"], a').filter({ hasText: /delete|remove|trash/i }).first();
        if (!(await del.count())) { out.push({ name, removed: false, note: `shown on ${new URL(url).pathname}, no delete control: remove by hand` }); done = true; break; }
        await Promise.all([page.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => {}), del.click({ timeout: 4_000 }).catch(() => {})]);
        await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
        const still = (await page.content().catch(() => "")).includes(name);
        out.push({ name, removed: !still, note: still ? `still on ${new URL(url).pathname}: remove by hand` : "removed" });
        done = true;
      }
      if (!done) out.push({ name, removed: true, note: "not shown on any page (not kept where the run can see)" });
    }
  } finally { await page.close().catch(() => {}); }
  return out;
}
