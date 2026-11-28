import fs from "node:fs";
import path from "node:path";

const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webm: "video/webm" };
const LIMIT = { image: 4_000_000, video: 8_000_000 };

/** Make a report self-contained: inline evidence images/videos as data: URIs so the single HTML file opens anywhere
 *  (no relative files, no network). Files over the size limit stay as relative links and are listed as not embedded. */
export function embedAssets(html: string, runDir: string): { html: string; embedded: number; skipped: string[] } {
  const skipped: string[] = []; let embedded = 0;
  // images are shown inline; drop the wrapping link to a separate file
  html = html.replace(/<a href="(evidence\/[^"]+\.(?:png|jpe?g))">(<img [^>]*>)<\/a>/gi, "$2");
  html = html.replace(/src="(evidence\/[^"]+\.(png|jpe?g|webm))"/gi, (m, rel: string, ext: string) => {
    const file = path.join(runDir, rel);
    try {
      const size = fs.statSync(file).size;
      if (size > (ext === "webm" ? LIMIT.video : LIMIT.image)) { skipped.push(rel); return m; }
      embedded++;
      return `src="data:${MIME[ext.toLowerCase()]};base64,${fs.readFileSync(file).toString("base64")}" data-file="${rel}"`;
    } catch { skipped.push(rel); return m; }
  });
  return { html, embedded, skipped };
}
