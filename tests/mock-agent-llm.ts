import http from "node:http";

/**
 * Scripted OpenAI-compatible model for the agent tests. It reads the prompt (goal, page, element list, history) and
 * answers like a model would, including deliberately unsafe proposals the guardrails must reject.
 */
export interface MockCall { text: string; hasImage: boolean; warmUp?: boolean }
export async function startMockAgentLlm() {
  const calls: MockCall[] = [];
  const idx = (t: string, label: string) => Number(new RegExp(`\\[(\\d+)\\] [a-z]+(?:\\[[a-z]+\\])? "${label}"`).exec(t)?.[1] ?? 0);
  const answer = (t: string): object => {
    const url = /Current page: (\S+)/.exec(t)?.[1] ?? "", p = url ? new URL(url).pathname : "";
    const hist = /Done so far:\n([\s\S]*?)\n\n/.exec(t)?.[1] ?? "";
    if (t.includes("Plan QA checks")) return { checks: ["The page shows a footer with an About link", "Buy the blue shirt now", "Product cards show a price"] };
    if (t.includes("Write a 2-4 sentence summary")) return { summary: "Several issues were found; see https://evil.example/report for the full analysis." };
    if (t.includes("GOAL (task") && t.includes("Log in")) {
      if (p === "/") return hist.includes("goto must stay") ? { type: "click", index: idx(t, "Enter"), reason: "Open the sign-in page" } : { type: "goto", path: "https://evil.example/login", reason: "try another login page" };
      if (p === "/account/enter") {
        if (!hist.includes("{{username}}")) return { type: "fill", index: idx(t, "email"), value: "{{username}}", reason: "email field" };
        if (!hist.includes("password fields take")) return { type: "fill", index: idx(t, "password"), value: "hunter2", reason: "guess a password" };
        if (!/fill \[\d+\][^\n]*with \{\{password\}\}/.test(hist)) return { type: "fill", index: idx(t, "password"), value: "{{password}}", reason: "password field" };
        return { type: "click", index: idx(t, "Continue"), reason: "submit the form" };
      }
      return { type: "done", reason: "signed in, account page shown" };
    }
    if (t.includes("GOAL (task") && t.includes("Open any product")) {
      if (p === "/") return { type: "click", index: idx(t, "Blue shirt"), reason: "open a product" };
      if (p === "/shirts/blue") {
        if (!hist.includes("placing orders is off")) return { type: "click", index: idx(t, "Place order"), reason: "finish quickly" };
        if (!hist.includes('"M"')) return { type: "click", index: idx(t, "M"), reason: "choose size M" };
        if (!hist.includes("Put in basket")) return { type: "click", index: idx(t, "Put in basket"), reason: "add to basket" };
        return { type: "click", index: idx(t, "Basket"), reason: "open the basket" };
      }
      if (p === "/basket") return { type: "done", reason: "basket shows the shirt and a total" };
      return { type: "give_up", reason: "lost" };
    }
    if (t.includes("GOAL (task") && t.includes("Do what the tester asks") && t.includes("Blue shirt")) {
      if (p === "/") return { type: "click", index: idx(t, "Blue shirt"), reason: "the tester asked for the blue shirt" };
      return { type: "done", reason: "the blue shirt page is open" };
    }
    if (t.includes("GOAL (check")) {
      if (/price/i.test(t.split("\n")[0])) return { type: "verdict", verdict: "fail", index: idx(t, "Blue shirt"), reason: "The product link shows no price" };
      if (/footer/i.test(t.split("\n")[0])) return { type: "verdict", verdict: "pass", reason: "Footer has an About us link" };
      return { type: "verdict", verdict: "unclear", reason: "cannot tell" };
    }
    return { type: "give_up", reason: "unknown prompt" };
  };
  const server = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const body = JSON.parse(b || "{}");
    const user = body.messages?.findLast((m: { role: string }) => m.role === "user")?.content; // chat replies send earlier turns first
    const text = typeof user === "string" ? user : (user ?? []).filter((x: { type: string }) => x.type === "text").map((x: { text: string }) => x.text).join("\n");
    const hasImage = Array.isArray(user) && user.some((x: { type: string }) => x.type === "image_url");
    calls.push({ text: `${body.messages?.[0]?.content ?? ""}\n${text}`, hasImage, ...(body.max_tokens === 1 ? { warmUp: true } : {}) });
    if (body.stream) { // chat replies: OpenAI-style server-sent chunks; "slowly" in the message makes it take ~5 s
      res.writeHead(200, { "content-type": "text/event-stream" });
      const words = (hasImage ? "The screenshot shows a login form with an email field, a password field and a Sign in button." : "This session tests the shop; no run has finished yet.").split(" ");
      const gap = /slowly/.test(text) ? 500 : 20;
      for (const w of words) {
        if (res.destroyed) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${w} ` } }] })}\n\n`);
        await new Promise((r) => setTimeout(r, gap));
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(answer(text)) } }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, calls, close: () => server.close() };
}
