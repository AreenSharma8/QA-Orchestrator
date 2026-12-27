import assert from "node:assert/strict";
import { test } from "node:test";
import { tidyAiReason } from "@qa/core/ai-text.ts";

/** Reports carry the AI's judgment, not its thinking out loud. */
test("drops self-talk and keeps the judgment", () => {
  const real = 'Hero "Get started" links to / (the homepage), not a docs/quickstart page with install steps. Note: this page only shows one link, so it fails the check. Oops. Wait: the answer should be one line. Let me just output. Actually, the reason should be short.';
  assert.equal(tidyAiReason(real), 'Hero "Get started" links to / (the homepage), not a docs/quickstart page with install steps. Note: this page only shows one link, so it fails the check.');
  assert.equal(tidyAiReason("<think>the user wants…</think>No price is shown on the product card."), "No price is shown on the product card.");
  assert.equal(tidyAiReason("The cart total includes shipping once. The total matches. The tax line is shown."), "The cart total includes shipping once. The total matches.");
  assert.equal(tidyAiReason("Let me check the page first."), "", "nothing but self-talk: empty, the caller writes its fallback");
  assert.equal(tidyAiReason("Footer links open pages with real content"), "Footer links open pages with real content");
  assert.equal(tidyAiReason("The form shows an error, wait, no, it does not"), "The form shows an error");
});
