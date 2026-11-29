import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubHar, scrubHeaders, scrubText } from "../src/app/scrub.ts";

const secrets = ["qa.user@example.com", "P@ss word&1"];

test("scrubText removes secret values in plain, JSON-escaped and URL-encoded form, and token-like JSON keys", () => {
  const body = JSON.stringify({ email: "qa.user@example.com", password: "P@ss word&1", accessToken: "abc", note: "ok" });
  const out = scrubText(body, secrets)!;
  assert.ok(!out.includes("qa.user@example.com") && !out.includes("P@ss word&1") && !out.includes("abc"));
  assert.match(out, /"note":"ok"/);
  assert.equal(scrubText(`u=${encodeURIComponent("qa.user@example.com")}&password=x1y2&z=1`, secrets), "u=[redacted]&password=[redacted]&z=1");
  assert.equal(scrubText(undefined, secrets), undefined);
});

test("scrubHeaders hides auth headers; scrubHar cleans headers, cookies, URLs and bodies", () => {
  assert.deepEqual(scrubHeaders({ Cookie: "sid=1", "content-type": "json", authorization: "Bearer x" }, secrets), { Cookie: "[redacted]", "content-type": "json", authorization: "[redacted]" });
  const har = { log: { entries: [{
    request: { url: "https://s.test/login?email=qa.user%40example.com", headers: [{ name: "Cookie", value: "a=b" }], cookies: [{ name: "a", value: "b" }], queryString: [{ name: "email", value: "qa.user@example.com" }], postData: { text: '{"password":"P@ss word&1"}' } },
    response: { headers: [{ name: "Set-Cookie", value: "sid=2" }], cookies: [{ name: "sid", value: "2" }], content: { text: '{"token":"t1","ok":true}' } },
  }] } };
  const out = scrubHar(har, secrets), s = JSON.stringify(out);
  for (const bad of ["qa.user", "P@ss", "a=b", "sid=2", "t1"]) assert.ok(!s.includes(bad), bad);
  assert.equal(JSON.parse(out.log.entries[0].response.content!.text!).ok, true, "non-sensitive body fields are kept");
});
