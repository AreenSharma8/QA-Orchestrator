import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { startExploreSite } from "./fixtures/explore-site.ts";
import { Classifier } from "@qa/runner/explore/classify.ts";
import { exploreGraph } from "@qa/runner/explore/crawl.ts";
import { TestData } from "@qa/runner/explore/data.ts";
import { buildReport, reportMarkdown } from "@qa/runner/explore/report.ts";
import { loadCases, writeSurveyFiles } from "@qa/runner/explore/survey.ts";
import type { SiteProfile } from "@qa/runner/explore/journey.ts";
import type { ExploreGraph } from "@qa/runner/explore/graph.ts";

/**
 * The walk-through a manual tester does first: sign up with the network and console watched, open every page and
 * record what is on it (cards, forms and fields, footer groups, contact links, the profile's extra fields), write test
 * cases from that map, then run them. On the fixture's journey shop (/gate/k), which has a profile page with a mobile
 * number and an address beyond the sign-up, a newsletter form, and a footer link to a missing page.
 */
let site: Awaited<ReturnType<typeof startExploreSite>>, browser: Browser, g: ExploreGraph;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-survey-"));
const profile: SiteProfile = { site: "127.0.0.1", requireSignIn: ["/gate/k/home", "/gate/k/profile"], journey: [], exploreRest: false, file: path.join(tmp, "127.0.0.1.yaml") };
before(async () => {
  for (const k of ["QA_LLM_BASE_URL", "QA_LLM_MODEL"]) delete process.env[k];
  site = await startExploreSite(); browser = await chromium.launch();
  const p = await browser.newPage({ viewport: { width: 1366, height: 850 } });
  try { g = await exploreGraph(p, `${site.url}/gate/login`, { classifier: new Classifier({ model: false }), data: new TestData({ seed: 11 }), signIn: { mode: "signup" }, site: profile, survey: true, evidenceDir: path.join(tmp, "ev"), logoutAtEnd: false }); } finally { await p.close(); }
});
after(async () => { await browser?.close(); site?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
const result = (re: RegExp) => g.survey!.results.find((r) => re.test(r.name));

test("sign-up with the network and console watched: the request carries the form, the server accepts it, the password stays out of the URL", () => {
  const s = g.survey!.signUp;
  assert.deepEqual(s.map((r) => [r.name, r.result]), [
    ["Sign-up sends the form's data", "pass"], ["The server accepts the sign-up", "pass"], ["The password stays out of the address", "pass"], ["Sent over HTTPS", "pass"], ["No console errors while signing up", "pass"],
  ], JSON.stringify(s));
  assert.match(s[0].details[0], /POST [^ ]+\/gate\/api\/signup → 200; fields sent: name, email, password/);
  assert.ok(!JSON.stringify(s).includes("password\":\""), "no values are recorded, only field names");
});

test("the site map: each page once, with its cards, forms and fields, footer links, contact links; the profile's fields beyond the sign-up", () => {
  const m = g.survey!.siteMap!;
  const home = m.pages.find((p) => p.path === "/gate/k/home")!;
  assert.equal(home.kind, "home");
  assert.deepEqual(home.cardGroups.map((c) => [c.heading, c.count]), [["Latest Collection", 3]], "three or more cards make a group");
  assert.ok(home.forms.some((f) => f.fields.some((x) => x.kind === "email") && f.submit.includes("Subscribe")), "the newsletter form");
  assert.deepEqual(home.contact.map((c) => c.kind).sort(), ["email", "phone"]);
  assert.ok(home.links.some((l) => l.region === "footer" && l.text === "Shipping Information"));
  assert.ok(m.pages.some((p) => /\/gate\/k\/product\/\d/.test(p.path)), "one item page from the first card");
  assert.equal(new Set(m.pages.map((p) => p.path)).size, m.pages.length, "each page once");
  assert.deepEqual(m.profile, { path: "/gate/k/profile", fields: ["Full name", "Email", "Mobile number", "Address"], beyondSignUp: ["Mobile number", "Address"] });
});

test("test cases written from the map and run: pages open, a broken footer link is caught, forms refuse empty and invalid input, the profile shows the account and keeps what is saved", () => {
  const types = new Set(g.survey!.cases.map((c) => c.type));
  for (const t of ["page_opens", "link_works", "contact_link", "card_opens", "form_validation", "email_validation", "profile_shows_account", "profile_saves"]) assert.ok(types.has(t as never), t);
  assert.equal(result(/"Shipping Information".*opens \/gate\/k\/missing/)!.result, "fail");
  assert.equal(result(/^TC-\d+ \/gate\/k\/home opens/)!.result, "pass");
  assert.equal(result(/form on \/gate\/k\/home refuses an empty submit/)!.result, "pass", JSON.stringify(result(/refuses an empty submit/)));
  assert.equal(result(/refuses an invalid email/)!.result, "pass", JSON.stringify(result(/refuses an invalid email/)));
  assert.equal(result(/profile shows the account's name and email/)!.result, "pass", JSON.stringify(result(/shows the account/)));
  const saves = result(/profile saves Mobile number, Address/)!;
  assert.equal(saves.result, "pass", JSON.stringify(saves)); assert.match(saves.details.join(" "), /after a reload: all kept/);
  const bug = g.findings!.find((f) => f.playbook === "test_case" && f.check === "link_works")!;
  assert.ok(bug && bug.screenshot && fs.statSync(bug.screenshot).size > 1000, "the failed case has its screenshot");
});

test("the files: site-map.md / test-cases.md next to the report; the report has the walk-through sections; a reviewed list is read from <host>.cases.json", () => {
  const dir = path.join(tmp, "out");
  assert.deepEqual(writeSurveyFiles(dir, g.survey), ["site-map.md", "site-map.json", "test-plan.md", "test-cases.md", "test-cases.json"]);
  const sm = fs.readFileSync(path.join(dir, "site-map.md"), "utf8");
  assert.match(sm, /Beyond the sign-up: \*\*Mobile number, Address\*\*/);
  assert.match(sm, /Footer · .*Shipping Information/);
  assert.match(fs.readFileSync(path.join(dir, "test-cases.md"), "utf8"), /\| TC-001 \|/);
  const md = reportMarkdown(buildReport(g));
  for (const h of ["## Sign-up, with the network and console watched", "## Walk-through (site map)", "## Test cases ("]) assert.ok(md.includes(h), h);
  fs.writeFileSync(path.join(tmp, "127.0.0.1.cases.json"), JSON.stringify(g.survey!.cases.slice(0, 2)));
  assert.equal(loadCases("127.0.0.1", tmp)!.length, 2);
  assert.equal(loadCases("nowhere.test", tmp), undefined);
});
