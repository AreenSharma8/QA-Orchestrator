import assert from "node:assert/strict";
import { test } from "node:test";
import { backendHosts, isFirstParty, siteStem, triage } from "@qa/core/triage.ts";
import { evaluate, parseSpec } from "@qa/runner/api/contract.ts";
import type { Defect } from "@qa/core/events.ts";

/** The site's own backend on another address is first-party: recognised by name among its fetch/XHR calls, or named. */
test("stems: role words and deployment suffixes are dropped; short or generic names give none", () => {
  assert.equal(siteStem("foreverfrontend-sigma.vercel.app"), "forever");
  assert.equal(siteStem("foreverbackend-theta.vercel.app"), "forever");
  assert.equal(siteStem("www.acme-web.netlify.app"), "acme");
  assert.equal(siteStem("myshop.test"), undefined, "too short to recognise anything by");
});

test("backend hosts: same name and called with fetch/XHR, never a third party or a plain link", () => {
  const calls = [
    { url: "https://foreverbackend-theta.vercel.app/api/user/register", type: "fetch" },
    { url: "https://forever-cdn.example.net/img.png", type: "image" },
    { url: "https://checkout-static-next.razorpay.com/x", type: "fetch" },
    { url: "https://res.cloudinary.com/a.jpg", type: "fetch" },
    { url: "https://foreverfrontend-sigma.vercel.app/api/me", type: "xhr" },
  ];
  assert.deepEqual(backendHosts("foreverfrontend-sigma.vercel.app", calls), ["foreverbackend-theta.vercel.app"]);
  assert.deepEqual(backendHosts("shop.test", calls, ["https://API.Shop-Backend.dev/v1", "shop.test"]), ["api.shop-backend.dev"], "named hosts, normalized; the site itself is not repeated");
  assert.equal(isFirstParty("foreverbackend-theta.vercel.app", { host: "foreverfrontend-sigma.vercel.app" }), false, "without the run's backend list it is another site");
  assert.equal(isFirstParty("foreverbackend-theta.vercel.app", { host: "foreverfrontend-sigma.vercel.app", siteHosts: ["foreverbackend-theta.vercel.app"] }), true);
});

test("a backend 5xx counts against the site; the contract judges backend calls", () => {
  const d = { id: "D1", kind: "http_5xx", title: "HTTP 500 on POST /api/user/register", url: "https://foreverfrontend-sigma.vercel.app/login", at: "", requestId: 1 } as Defect;
  const req = { method: "POST", url: "https://foreverbackend-theta.vercel.app/api/user/register", status: 500 };
  const ctx = (siteHosts?: string[]) => ({ host: "foreverfrontend-sigma.vercel.app", siteHosts, request: () => req }) as never;
  assert.equal(triage(d, ctx()).firstParty, false);
  assert.equal(triage(d, ctx(["foreverbackend-theta.vercel.app"])).firstParty, true);
  const spec = parseSpec(JSON.stringify({ openapi: "3.0.0", info: { title: "t", version: "1" }, paths: { "/api/list": { get: { responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } } } } } }));
  const call = [{ method: "GET", url: "https://foreverbackend-theta.vercel.app/api/list", status: 200, contentType: "application/json", body: "{}" }];
  assert.equal(evaluate(spec, "x", call, "foreverfrontend-sigma.vercel.app").results.length, 0);
  assert.equal(evaluate(spec, "x", call, "foreverfrontend-sigma.vercel.app", ["foreverbackend-theta.vercel.app"]).results.length, 1);
});
