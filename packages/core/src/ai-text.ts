/**
 * The AI's verdict reasons as reports show them. Small models sometimes think out loud in the answer ("Oops. Wait: the
 * answer should be one line. Let me just output…"); only the judgment itself reaches steps, findings and reports.
 * - <think>…</think> blocks and everything from the first self-talk marker on are dropped.
 * - At most two sentences are kept.
 * - When nothing usable is left, the result is empty (the caller writes its own fallback, e.g. "verdict fail").
 */
const SELF_TALK = /(?:^|[\s.!?;:,(])(?:oops|wait[,.!:]|hmm+|let me|let's|actually[,]|i think|i'll |i will |i need to|i should|okay[,.]|ok[,.]|so the answer|the answer should|final answer|output:|as an ai)/i;
export function tidyAiReason(raw: string): string {
  let s = String(raw ?? "").replace(/<think>[\s\S]*?(<\/think>|$)/gi, " ").replace(/```[\s\S]*?```/g, " ").replace(/\s+/g, " ").trim();
  const m = SELF_TALK.exec(s);
  if (m) s = s.slice(0, m.index + (/[\s.!?;:,(]/.test(m[0][0]) ? 1 : 0)).trim();
  const sentences = s.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? [];
  s = sentences.slice(0, 2).join(" ").replace(/\s+/g, " ").trim();
  s = s.replace(/[\s,;:(-]+$/, "");
  return s.length >= 8 ? s : "";
}
