import type { ApiCheck, Severity, Step } from "../types.ts";
import { canonical, fieldRole, pathPattern, sha, slugOf } from "./inventory.ts";
import type { Catalog, CatalogCase, CatalogWorkflow, FieldInfo, Inventory, PageInfo } from "./types.ts";

export const GENERATOR = "rules-1";
export const FORMULA_VERSION = "det-1";
/** Fixed weights per severity. Changing them is a catalog change (new version), never a per-run decision. */
export const WEIGHTS: Record<Severity, number> = { critical: 10, high: 5, medium: 3, low: 1, info: 0 };

export interface GenerateOptions { version: number; createdAt: string; inventoryFile: string; account?: string; includeTestPayment?: boolean; allowPlaceOrder?: boolean; allowHosts?: string[]; prev?: Catalog /* approved baseline: keeps case versions, bumps changed ones */ }

/** Deterministic: the same inventory (structure) always produces the same cases, ids, steps and hash. */
export function generateCatalog(inv: Inventory, o: GenerateOptions): Catalog {
  const cases: CatalogCase[] = [];
  const workflows: CatalogWorkflow[] = [];
  const routes: string[] = [];
  const api: ApiCheck[] = [];
  const add = (c: Omit<CatalogCase, "version" | "weight">) => { if (!cases.some((x) => x.id === c.id)) cases.push({ ...c, version: 1, weight: WEIGHTS[c.severity] }); };
  const acct = (o.account ?? inv.account ?? "admin").toUpperCase();
  const env = (k: string) => `QA_SECRET_${k}`;
  const auth = inv.auth;
  const loginPath = auth.loginPath;
  const out = inv.pages.filter((p) => p.state === "logged-out");
  const inn = inv.pages.filter((p) => p.state === "logged-in");

  // ---------------- 1. public pages: load, console, network, speed, a11y, fit ----------------
  for (const p of out.filter((x) => !x.requiresAuth && !x.error)) {
    const s = slugOf(p.path), g = `route:${p.path}`, dyn = p.dynamic.detected || undefined;
    routes.push(p.path);
    const base = { page: p.path, mode: "public" as const, preconditions: ["logged out"], group: g, dynamic: dyn };
    add({ ...base, id: `P-${s}-LOAD`, feature: `${p.purpose}: page load`, category: "functionality", severity: "high", steps: [`Open ${p.path}`], expected: "HTTP 2xx and the page renders", automatedBy: [`route-load:${p.path}`] });
    add({ ...base, id: `P-${s}-CONSOLE`, feature: "console errors", category: "reliability", severity: "medium", steps: [`Open ${p.path}`, "Read the browser console"], expected: "No console errors or uncaught exceptions on load", automatedBy: [`console-clean:${p.path}`] });
    add({ ...base, id: `P-${s}-NETWORK`, feature: "network calls", category: "reliability", severity: "medium", steps: [`Open ${p.path}`, "Record every network call"], expected: "Every sub-request returns 2xx/3xx", automatedBy: [`network-clean:${p.path}`] });
    add({ ...base, id: `P-${s}-SPEED`, feature: "page speed", category: "reliability", severity: "low", steps: [`Open ${p.path} on a fresh session`], expected: "Load event under 3 s and under 3 MB transferred", automatedBy: [`perf-load:${p.path}`] });
    add({ ...base, id: `P-${s}-A11Y`, feature: "accessibility smoke", category: "uiux", severity: "low", steps: [`Inspect ${p.path}`], expected: "lang, title, viewport meta, image alt text and labelled form controls present", automatedBy: [`a11y-smoke:${p.path}`] });
    add({ ...base, id: `P-${s}-FIT`, feature: "responsive fit", category: "uiux", severity: "medium", steps: [`Open ${p.path} at desktop, 768 px and 375 px`], expected: "No horizontal scrolling at any size", automatedBy: [`responsive-overflow-desktop:${p.path}`, `responsive-overflow-tablet:${p.path}`, `responsive-overflow:${p.path}`] });
  }

  // ---------------- 2. protected pages redirect when logged out ----------------
  for (const p of out.filter((x) => x.requiresAuth)) {
    const id = `AUTH-${slugOf(p.path)}-REDIRECT`;
    workflows.push({ name: id, mode: "public", steps: [{ action: "goto", url: p.path }, { action: "wait", ms: 1500 }, { action: "expectUrlContains", contains: p.landedPath, tc: id }] });
    add({ id, page: p.path, feature: "access control", category: "security", severity: "high", mode: "public", preconditions: ["logged out"], group: id, steps: [`Open ${p.path} while logged out`], expected: `Redirected to ${p.landedPath}; no private content shown`, automatedBy: [`tc:${id}`] });
  }

  // ---------------- 3. login form ----------------
  const field = (f: { fields: FieldInfo[] } | undefined, role: string) => f?.fields.find((x) => fieldRole(x) === role);
  const waitApi = (p?: string) => (p ? { contains: p, timeoutMs: 30000 } : undefined);
  const loginSteps = (emailEnv: string, pwEnv: string, tc?: string): Step[] => {
    const em = field(auth.login, "email"), pw = field(auth.login, "password");
    return [{ action: "goto", url: loginPath! }, { action: "fillEnv", selector: em!.selector, env: emailEnv, tc }, { action: "fillEnv", selector: pw!.selector, env: pwEnv, tc }, { action: "click", selector: auth.login!.submit!.selector, waitFor: waitApi(auth.loginApi), tc }, { action: "wait", ms: 1500 }];
  };
  const canLogin = !!(loginPath && auth.login?.submit && field(auth.login, "email") && field(auth.login, "password"));
  type Ob = { validation: { invalid: string[]; alerts: string[] }; newText?: string[] } | undefined;
  // Browser-native messages ("Please fill out/in this field.") change with the browser and OS language, so they are
  // asserted as "a field is flagged invalid", never by wording. Only messages written by the site are matched as text.
  const nativeV = (ob: Ob) => (ob?.validation.invalid.length ? true : undefined);
  const msg = (ob: Ob) => (ob?.validation.invalid.length ? undefined : ob?.validation.alerts[0] ?? ob?.newText?.[0]);
  const shown = (ob: Ob) => ob?.validation.invalid[0] ?? ob?.validation.alerts[0] ?? ob?.newText?.[0];
  const said = (ob: Ob) => (shown(ob) ? ` and shows ${nativeV(ob) ? `the browser's required-field message (seen: "${shown(ob)}")` : `"${shown(ob)}"`}` : "");
  if (canLogin) {
    const lp = loginPath!, sub = auth.login!.submit!;
    const em = field(auth.login, "email")!;
    {
      const id = "F-LOGIN-EMPTY", m = msg(auth.emptyLogin), nat = nativeV(auth.emptyLogin), sx = said(auth.emptyLogin);
      workflows.push({ name: id, mode: "public", negative: true, steps: [{ action: "goto", url: lp }, { action: "click", selector: sub.selector, waitFor: auth.emptyLogin?.posts.length ? waitApi(auth.loginApi) : undefined, tc: id }, { action: "expectUrlContains", contains: lp, tc: id }, { action: "expectValidation", text: m, native: nat, tc: id }] });
      add({ id, page: lp, feature: "login form: empty submit", category: "functionality", severity: "medium", mode: "public", preconditions: ["logged out"], group: id, steps: ["Open the login page", "Leave every field empty", `Click "${sub.text}"`], expected: `Stays on ${lp}${sx || " with validation feedback"}`, automatedBy: [`tc:${id}`] });
    }
    if (em.type === "email" || auth.badEmailLogin) {
      const id = "F-LOGIN-BADEMAIL", m = msg(auth.badEmailLogin), nat = nativeV(auth.badEmailLogin), sx = said(auth.badEmailLogin);
      workflows.push({ name: id, mode: "public", negative: true, steps: [{ action: "goto", url: lp }, { action: "fill", selector: em.selector, value: "not-an-email", tc: id }, { action: "click", selector: sub.selector, waitFor: auth.badEmailLogin?.posts.length ? waitApi(auth.loginApi) : undefined, tc: id }, { action: "expectUrlContains", contains: lp, tc: id }, { action: "expectValidation", text: m, native: nat, tc: id }] });
      add({ id, page: lp, feature: "login form: malformed email", category: "functionality", severity: "medium", mode: "public", preconditions: ["logged out"], group: id, steps: ["Type 'not-an-email' as the email", `Click "${sub.text}"`], expected: `Stays on ${lp}${sx || " with validation feedback"}`, automatedBy: [`tc:${id}`] });
    }
    // 2 fields -> 4 combinations
    const matrix: [string, string, string, string][] = [
      ["F-LOGIN-L01", env(`${acct}_EMAIL`), env(`${acct}_PASSWORD`), "valid email + valid password"],
      ["F-LOGIN-L02", env("LOGIN_WRONG_EMAIL"), env(`${acct}_PASSWORD`), "wrong email + valid password"],
      ["F-LOGIN-L03", env(`${acct}_EMAIL`), env("LOGIN_WRONG_PASSWORD"), "valid email + wrong password"],
      ["F-LOGIN-L04", env("LOGIN_WRONG_EMAIL"), env("LOGIN_WRONG_PASSWORD"), "wrong email + wrong password"],
    ];
    for (const [id, e, p, label] of matrix) {
      const ok = id === "F-LOGIN-L01";
      workflows.push({ name: id, mode: "credentialed", negative: !ok, steps: [...loginSteps(e, p, id), ok ? { action: "expectUrlNot", contains: lp, tc: id } : { action: "expectUrlContains", contains: lp, tc: id }] });
      add({ id, page: lp, feature: `login: ${label}`, category: ok ? "functionality" : "security", severity: ok ? "critical" : "high", mode: "credentialed", preconditions: ["logged out", "test data loaded"], group: id, steps: [`Enter ${label}`, `Click "${sub.text}"`], expected: ok ? `Leaves ${lp} (logged in)` : `Rejected: stays on ${lp}`, automatedBy: [`tc:${id}`] });
    }
  }

  // ---------------- 4. sign-up form ----------------
  const su = auth.signup;
  if (loginPath && su?.submit && field(su, "name") && field(su, "email") && field(su, "password")) {
    const lp = loginPath;
    const reveal: Step[] = su.revealedBy ? [{ action: "click", selector: su.revealedBy }] : [];
    const nm = field(su, "name")!, em = field(su, "email")!, pw = field(su, "password")!;
    {
      const id = "F-SIGNUP-EMPTY", m = msg(auth.emptySignup), nat = nativeV(auth.emptySignup), sx = said(auth.emptySignup);
      workflows.push({ name: id, mode: "public", negative: true, steps: [{ action: "goto", url: lp }, ...reveal, { action: "click", selector: su.submit.selector, waitFor: auth.emptySignup?.posts.length ? waitApi(auth.signupApi) : undefined, tc: id }, { action: "expectUrlContains", contains: lp, tc: id }, { action: "expectValidation", text: m, native: nat, tc: id }] });
      add({ id, page: lp, feature: "sign-up form: empty submit", category: "functionality", severity: "medium", mode: "public", preconditions: ["logged out"], group: id, steps: ["Open the sign-up form", "Leave every field empty", `Click "${su.submit.text}"`], expected: `No account created; stays on ${lp}${sx}`, automatedBy: [`tc:${id}`] });
    }
    // 3 fields -> 8 combinations (V valid, X invalid)
    const combos = ["VVV", "XVV", "VXV", "VVX", "XXV", "XVX", "VXX", "XXX"];
    combos.forEach((pat, i) => {
      const id = `F-SIGNUP-S0${i + 1}`, ok = pat === "VVV";
      const pick = (j: number, k: string) => env(`SIGNUP_${pat[j] === "V" ? "VALID" : "INVALID"}_${k}`);
      const bad = ["name", "email", "password"].filter((_, j) => pat[j] === "X");
      workflows.push({ name: id, mode: "credentialed", negative: !ok, steps: [{ action: "goto", url: lp }, ...reveal,
        { action: "fillEnv", selector: nm.selector, env: pick(0, "NAME"), tc: id }, { action: "fillEnv", selector: em.selector, env: pick(1, "EMAIL"), tc: id }, { action: "fillEnv", selector: pw.selector, env: pick(2, "PASSWORD"), tc: id },
        { action: "click", selector: su.submit!.selector, waitFor: waitApi(auth.signupApi), tc: id }, { action: "wait", ms: 1500 },
        ok ? { action: "expectUrlNot", contains: lp, tc: id } : { action: "expectUrlContains", contains: lp, tc: id }] });
      add({ id, page: lp, feature: ok ? "sign-up: all fields valid" : `sign-up: invalid ${bad.join(" + ")}`, category: ok ? "functionality" : "security", severity: ok ? "critical" : "high", mode: "credentialed", preconditions: ["logged out", "test data loaded"], group: id, steps: [`Fill name/email/password as ${pat} (V valid, X invalid)`, `Click "${su.submit!.text}"`], expected: ok ? `Account created; leaves ${lp}` : `Rejected: no account created; stays on ${lp}`, automatedBy: [`tc:${id}`] });
    });
  }

  // ---------------- 5. logged-in pages (one workflow each; login is the precondition) ----------------
  const pre = canLogin ? [...loginSteps(env(`${acct}_EMAIL`), env(`${acct}_PASSWORD`)), { action: "expectUrlNot", contains: loginPath! } as Step] : [];
  if (canLogin) for (const p of inn.filter((x) => !x.error && x.path !== loginPath)) {
    const s = slugOf(p.path), id = `LP-${s}`, sfx = " (logged in)", dyn = p.dynamic.detected || undefined;
    workflows.push({ name: id, mode: "credentialed", steps: [...pre, { action: "goto", url: p.path }, { action: "expectUrlContains", contains: p.path, tc: `${id}-LOAD` }, { action: "pageChecks" }] });
    const base = { page: p.path, mode: "credentialed" as const, preconditions: ["logged in with the test account"], group: id, dynamic: dyn };
    add({ ...base, id: `${id}-LOAD`, feature: `${p.purpose}: page load (logged in)`, category: "functionality", severity: "high", steps: ["Log in", `Open ${p.path}`], expected: `Stays on ${p.path} (not redirected)`, automatedBy: [`tc:${id}-LOAD`] });
    add({ ...base, id: `${id}-CONSOLE`, feature: "console errors (logged in)", category: "reliability", severity: "medium", steps: [`Open ${p.path}`, "Read the console"], expected: "No console errors", automatedBy: [`console-clean:${p.path}${sfx}`] });
    add({ ...base, id: `${id}-NETWORK`, feature: "network calls (logged in)", category: "reliability", severity: "medium", steps: [`Open ${p.path}`, "Record network calls"], expected: "Every call returns 2xx/3xx", automatedBy: [`network-clean:${p.path}${sfx}`] });
    add({ ...base, id: `${id}-SPEED`, feature: "page speed (logged in)", category: "reliability", severity: "low", steps: [`Open ${p.path}`], expected: "Load under 3 s and 3 MB", automatedBy: [`perf-load:${p.path}${sfx}`] });
    add({ ...base, id: `${id}-A11Y`, feature: "accessibility smoke (logged in)", category: "uiux", severity: "low", steps: [`Inspect ${p.path}`], expected: "Basic accessibility attributes present", automatedBy: [`a11y-smoke:${p.path}${sfx}`] });
    add({ ...base, id: `${id}-FIT`, feature: "responsive fit (logged in)", category: "uiux", severity: "medium", steps: [`Open ${p.path} at three sizes`], expected: "No horizontal scrolling", automatedBy: [`responsive-overflow-desktop:${p.path}${sfx}`, `responsive-overflow-tablet:${p.path}${sfx}`, `responsive-overflow:${p.path}${sfx}`] });
  }

  // ---------------- 6. shop journey (dependent steps: a failure blocks the rest) ----------------
  const sh = inv.shop;
  if (sh?.productPath && sh.statePath) {
    const name = "J-SHOP", needLogin = sh.state === "logged-in";
    if (!needLogin || canLogin) {
      const steps: Step[] = needLogin ? [...pre] : [];
      const mode = needLogin ? "credentialed" as const : "public" as const;
      const c = (id: string, feature: string, severity: Severity, expected: string, human: string[]) => add({ id, page: sh.statePath!, feature, category: "functionality", severity, mode, preconditions: needLogin ? ["logged in with the test account"] : ["none"], group: name, steps: human, expected, automatedBy: [`tc:${id}`] });
      const prodSel = `a[href*="${sh.productLinkPrefix}"]`;
      steps.push({ action: "goto", url: sh.statePath }, { action: "wait", ms: 2500 }, { action: "expectCount", selector: prodSel, min: 1, tc: "SHOP-PRODUCTS-LISTED" }, { action: "checkImages", tc: "SHOP-IMAGES", soft: true });
      c("SHOP-PRODUCTS-LISTED", "product listing", "high", `At least one product is listed on ${sh.statePath}`, [`Open ${sh.statePath}`, "Count product links"]);
      add({ id: "SHOP-IMAGES", page: sh.statePath, feature: "product images", category: "uiux", severity: "medium", mode, preconditions: [], group: name, steps: [`Open ${sh.statePath}`, "Check every image loaded"], expected: "No broken images", automatedBy: ["tc:SHOP-IMAGES"] });
      steps.push({ action: "goto", url: sh.productPath }, { action: "expectUrlContains", contains: sh.productPath, tc: "SHOP-PDP-OPENS" });
      if (sh.productName) steps.push({ action: "expectText", selector: "body", text: sh.productName, tc: "SHOP-PDP-OPENS" });
      c("SHOP-PDP-OPENS", "product detail page", "high", `${sh.productPath} opens and shows "${sh.productName ?? "the product"}"`, [`Open ${sh.productPath}`]);
      if (sh.variants?.options.length) {
        steps.push({ action: "expectCount", selector: sh.variants.options[0].selector.split(">>")[0], min: 1, tc: "SHOP-VARIANT-OPTIONS" });
        c("SHOP-VARIANT-OPTIONS", `${sh.variants.label} options`, "medium", `${sh.variants.label} options are shown (${sh.variants.options.map((x) => x.text).join(", ")})`, ["Inspect the product options"]);
      }
      if (sh.addToCart && sh.cartCount?.selector) {
        if (sh.noVariantBlocked) {
          steps.push({ action: "rememberNumber", selector: sh.cartCount.selector, key: "cart" }, { action: "click", selector: sh.addToCart.selector, tc: "SHOP-VARIANT-REQUIRED" }, { action: "wait", ms: 1500 }, { action: "expectNumber", selector: sh.cartCount.selector, key: "cart", delta: 0, tc: "SHOP-VARIANT-REQUIRED" });
          c("SHOP-VARIANT-REQUIRED", "variant must be chosen", "medium", `Add to cart without a ${sh.variants?.label ?? "variant"} is refused${sh.noVariantMessage ? ` ("${sh.noVariantMessage}")` : ""}; cart count unchanged`, [`Click "${sh.addToCart.text}" without choosing an option`]);
        }
        const opt = sh.variants?.options[0];
        if (opt) steps.push(opt.selector.includes(">>option=") ? { action: "fill", selector: opt.selector.split(">>")[0], value: opt.text, tc: "SHOP-ADD-TO-CART" } : { action: "click", selector: opt.selector, tc: "SHOP-ADD-TO-CART" });
        steps.push({ action: "rememberNumber", selector: sh.cartCount.selector, key: "cart" }, { action: "click", selector: sh.addToCart.selector, tc: "SHOP-ADD-TO-CART" }, { action: "wait", ms: 2500 }, { action: "expectNumber", selector: sh.cartCount.selector, key: "cart", delta: 1, tc: "SHOP-ADD-TO-CART" });
        c("SHOP-ADD-TO-CART", "add to cart", "critical", `Choosing ${opt ? `"${opt.text}"` : "the product"} and clicking "${sh.addToCart.text}" increases the cart count by 1`, [opt ? `Choose "${opt.text}"` : "Open the product", `Click "${sh.addToCart.text}"`]);
      }
      if (sh.cartPath) {
        steps.push({ action: "goto", url: sh.cartPath });
        if (sh.productName) { steps.push({ action: "expectText", selector: "body", text: sh.productName, tc: "SHOP-CART-CONTAINS", soft: true }); c("SHOP-CART-CONTAINS", "cart contents", "high", `The cart lists "${sh.productName}"${sh.variants?.options[0] ? ` with option "${sh.variants.options[0].text}"` : ""}`, [`Open ${sh.cartPath}`]); if (sh.variants?.options[0]) steps.push({ action: "expectText", selector: "body", text: sh.variants.options[0].text, tc: "SHOP-CART-CONTAINS", soft: true }); }
        if (sh.totals && (sh.totals.total !== undefined && sh.totals.subtotal !== undefined)) { steps.push({ action: "checkCartMath", tc: "SHOP-CART-MATH", soft: true }); c("SHOP-CART-MATH", "cart totals", "high", "Total equals subtotal plus shipping/delivery", [`Open ${sh.cartPath}`, "Read subtotal, shipping and total"]); }
        if (sh.checkout && sh.checkoutPath) {
          steps.push({ action: "click", selector: sh.checkout.selector, tc: "SHOP-CHECKOUT-OPENS" }, { action: "expectUrlContains", contains: sh.checkoutPath, tc: "SHOP-CHECKOUT-OPENS" });
          c("SHOP-CHECKOUT-OPENS", "checkout navigation", "high", `"${sh.checkout.text}" opens ${sh.checkoutPath}`, [`Click "${sh.checkout.text}"`]);
          const af = sh.addressFields ?? [];
          if (af.length) {
            for (const f of af.slice(0, 15)) steps.push({ action: "expectVisible", selector: f.selector, tc: "SHOP-ADDRESS-FIELDS" });
            c("SHOP-ADDRESS-FIELDS", "delivery address form", "medium", `The address form shows ${af.length} field(s): ${af.map((f) => f.placeholder || f.label || f.name).join(", ")}${af.some((f) => f.required) ? `; required: ${af.filter((f) => f.required).map((f) => f.placeholder || f.name).join(", ")}` : ""}`, [`Inspect ${sh.checkoutPath}`]);
            const keyOf: Record<string, string> = { first_name: "FIRST_NAME", last_name: "LAST_NAME", email: "EMAIL", street: "STREET", city: "CITY", state: "STATE", zipcode: "ZIPCODE", country: "COUNTRY", phone: "PHONE" };
            const fills = af.map((f) => ({ f, k: keyOf[fieldRole(f)] })).filter((x) => x.k);
            if (fills.length) { for (const { f, k } of fills) steps.push({ action: "fillEnv", selector: f.selector, env: env(`ADDRESS_${k}`), tc: "SHOP-ADDRESS-ACCEPTS" }); c("SHOP-ADDRESS-ACCEPTS", "delivery address entry", "medium", `${fills.length} address field(s) accept the test address`, ["Fill the address from the test data (no order is placed)"]); }
          }
          for (const p of sh.paymentOptions ?? []) steps.push(p.text.startsWith("[logo]") ? { action: "expectVisible", selector: p.selector, tc: "SHOP-PAYMENT-OPTIONS" } : { action: "expectText", selector: "body", text: p.text, tc: "SHOP-PAYMENT-OPTIONS" });
          if (sh.paymentOptions?.length) c("SHOP-PAYMENT-OPTIONS", "payment options", "medium", `Payment options shown: ${sh.paymentOptions.map((p) => p.text).join(", ")} (inspected only; nothing is paid)`, ["Inspect the payment section"]);
          if (o.includeTestPayment) {
            const place = { action: "click", selector: 'button:has-text("PLACE ORDER")', allowIrreversible: true, tc: "SHOP-TEST-PAYMENT-OPENS" } as Step;
            steps.push(place, { action: "wait", ms: 4000 }, { action: "expectVisible", selector: "iframe", tc: "SHOP-TEST-PAYMENT-OPENS" });
            c("SHOP-TEST-PAYMENT-OPENS", "payment window (TEST MODE, opt-in)", "medium", "Placing the order opens the payment window (test keys only; card entry is not automated)", ["Click PLACE ORDER (explicitly enabled with --include-test-payment)"]);
          }
        }
        if (sh.cartRemove) steps.push({ action: "goto", url: sh.cartPath }, { action: "click", selector: sh.cartRemove.selector, optional: true }); // restore the test account's cart
      }
      workflows.push({ name, mode, steps });
    }
  }

  // ---------------- 6a. end-to-end user journey: sign up -> log in with the same details -> home -> product -> size
  //                     -> cart -> checkout -> address -> payment type [-> place order (COD, opt-in) -> track order] ----------------
  const su2 = auth.signup, sh2 = inv.shop;
  if (canLogin && su2?.submit && field(su2, "name") && field(su2, "email") && field(su2, "password") && sh2?.productPath && sh2.addToCart && sh2.cartPath) {
    const name = "J-USER-JOURNEY", lp = loginPath!;
    const st: Step[] = [];
    const jc = (id: string, feature: string, severity: Severity, expected: string, human: string[], category: CatalogCase["category"] = "functionality") =>
      add({ id, page: lp, feature: `journey: ${feature}`, category, severity, mode: "credentialed", preconditions: ["test data loaded", "each step needs the previous one"], group: name, steps: human, expected, automatedBy: [`tc:${id}`] });
    const E = (k: string) => env(`SIGNUP_VALID_${k}`);
    // 1. sign up with a fresh account
    st.push({ action: "goto", url: lp }, ...(su2.revealedBy ? [{ action: "click", selector: su2.revealedBy } as Step] : []),
      { action: "fillEnv", selector: field(su2, "name")!.selector, env: E("NAME"), tc: "J01-SIGNUP" }, { action: "fillEnv", selector: field(su2, "email")!.selector, env: E("EMAIL"), tc: "J01-SIGNUP" }, { action: "fillEnv", selector: field(su2, "password")!.selector, env: E("PASSWORD"), tc: "J01-SIGNUP" },
      { action: "click", selector: su2.submit.selector, waitFor: waitApi(auth.signupApi), tc: "J01-SIGNUP" }, { action: "wait", ms: 2000 }, { action: "expectUrlNot", contains: lp, tc: "J01-SIGNUP" });
    jc("J01-SIGNUP", "sign up", "critical", `A new account is created and the user leaves ${lp}`, ["Open the sign-up form", "Fill name, a unique email and a valid password", `Click "${su2.submit.text}"`]);
    // 2. log out (clear the session) and log in with the same details
    const em = field(auth.login, "email")!, pw = field(auth.login, "password")!;
    st.push({ action: "clearSession" }, { action: "goto", url: lp }, { action: "fillEnv", selector: em.selector, env: E("EMAIL"), tc: "J02-LOGIN" }, { action: "fillEnv", selector: pw.selector, env: E("PASSWORD"), tc: "J02-LOGIN" },
      { action: "click", selector: auth.login!.submit!.selector, waitFor: waitApi(auth.loginApi), tc: "J02-LOGIN" }, { action: "wait", ms: 2000 }, { action: "expectUrlNot", contains: lp, tc: "J02-LOGIN" });
    jc("J02-LOGIN", "log in with the new account", "critical", `Logging in with the same email and password leaves ${lp}`, ["Log out (clear the session)", "Log in with the details used to sign up"]);
    // 3. home page: scroll everything, data and images load, network and console captured
    const prodSel = `a[href*="${sh2.productLinkPrefix}"]`;
    st.push({ action: "goto", url: "/", tc: "J03-HOME" }, { action: "expectUrlNot", contains: lp, tc: "J03-HOME" }, { action: "scrollPage", tc: "J03-HOME" }, { action: "checkImages", tc: "J03-HOME", soft: true },
      { action: "capturePanel", tab: "network", tc: "J03-HOME" }, { action: "capturePanel", tab: "console", tc: "J03-HOME" });
    jc("J03-HOME", "home page loads fully", "high", "Home stays logged in, the whole page scrolls, every image loads; network and console are captured", ["Open /", "Scroll to the bottom", "Check images, network and console"]);
    // 4. products: the discovered product is opened from the listing
    if (sh2.statePath && sh2.statePath !== "/") st.push({ action: "goto", url: sh2.statePath });
    st.push({ action: "expectCount", selector: prodSel, min: 1, tc: "J04-PRODUCT" }, { action: "click", selector: `a[href*="${sh2.productPath}"]`, tc: "J04-PRODUCT" }, { action: "wait", ms: 2000 }, { action: "expectUrlContains", contains: sh2.productPath, tc: "J04-PRODUCT" });
    jc("J04-PRODUCT", "open a product", "high", `Products are listed and clicking "${sh2.productName ?? sh2.productPath}" opens ${sh2.productPath}`, [`Open ${sh2.statePath ?? "/"}`, "Click the product"]);
    // 5. size, add to cart
    const opt = sh2.variants?.options[0];
    if (opt) { st.push(opt.selector.includes(">>option=") ? { action: "fill", selector: opt.selector.split(">>")[0], value: opt.text, tc: "J05-SIZE" } : { action: "click", selector: opt.selector, tc: "J05-SIZE" }); jc("J05-SIZE", `choose ${sh2.variants!.label}`, "medium", `Option "${opt.text}" can be selected`, [`Click "${opt.text}"`]); }
    if (sh2.cartCount?.selector) st.push({ action: "rememberNumber", selector: sh2.cartCount.selector, key: "cart" });
    st.push({ action: "click", selector: sh2.addToCart.selector, tc: "J06-ADD-TO-CART" }, { action: "wait", ms: 2500 });
    if (sh2.cartCount?.selector) st.push({ action: "expectNumber", selector: sh2.cartCount.selector, key: "cart", delta: 1, tc: "J06-ADD-TO-CART" });
    jc("J06-ADD-TO-CART", "add to cart", "critical", `"${sh2.addToCart.text}" adds the item${sh2.cartCount?.selector ? " (cart count +1)" : ""}`, [`Click "${sh2.addToCart.text}"`]);
    // 6. cart
    st.push({ action: "goto", url: sh2.cartPath, tc: "J07-CART" });
    if (sh2.productName) st.push({ action: "expectText", selector: "body", text: sh2.productName, tc: "J07-CART", soft: true });
    if (sh2.totals?.total !== undefined && sh2.totals?.subtotal !== undefined) st.push({ action: "checkCartMath", tc: "J07-CART", soft: true });
    jc("J07-CART", "cart", "high", `The cart lists "${sh2.productName ?? "the product"}"${sh2.totals?.total !== undefined ? " and total = subtotal + shipping" : ""}`, [`Open ${sh2.cartPath}`]);
    // 7. continue to checkout, address, payment type
    if (sh2.checkout && sh2.checkoutPath) {
      st.push({ action: "click", selector: sh2.checkout.selector, tc: "J08-CHECKOUT" }, { action: "expectUrlContains", contains: sh2.checkoutPath, tc: "J08-CHECKOUT" });
      jc("J08-CHECKOUT", "continue to checkout", "high", `"${sh2.checkout.text}" opens ${sh2.checkoutPath}`, [`Click "${sh2.checkout.text}"`]);
      const keyOf: Record<string, string> = { first_name: "FIRST_NAME", last_name: "LAST_NAME", email: "EMAIL", street: "STREET", city: "CITY", state: "STATE", zipcode: "ZIPCODE", country: "COUNTRY", phone: "PHONE" };
      const fills = (sh2.addressFields ?? []).map((f) => ({ f, k: keyOf[fieldRole(f)] })).filter((x) => x.k);
      if (fills.length) { for (const { f, k } of fills) st.push({ action: "fillEnv", selector: f.selector, env: env(`ADDRESS_${k}`), tc: "J09-ADDRESS" }); jc("J09-ADDRESS", "delivery address", "high", `All ${fills.length} address field(s) accept the test address`, ["Fill the delivery address from the test data"]); }
      const pays = sh2.paymentOptions ?? [];
      const cod = pays.find((p) => /cash on delivery|\bcod\b/i.test(p.text));
      const pick = cod ?? pays[0];
      if (pick) { st.push({ action: "click", selector: pick.selector, tc: "J10-PAYMENT" }); jc("J10-PAYMENT", "select payment type", "medium", `Payment type "${pick.text}" can be selected (no payment is made)`, [`Click "${pick.text}"`]); }
      // 8. place the order (opt-in, Cash on Delivery only) and track it
      if (o.allowPlaceOrder && cod && sh2.placeOrder) {
        st.push({ action: "click", selector: sh2.placeOrder.selector, allowIrreversible: true, tc: "J11-PLACE-ORDER" }, { action: "wait", ms: 4000 }, { action: "expectUrlNot", contains: sh2.checkoutPath, tc: "J11-PLACE-ORDER" });
        jc("J11-PLACE-ORDER", "place order (Cash on Delivery, opt-in)", "critical", "The order is placed with Cash on Delivery and the user leaves the checkout page (enabled with --allow-place-order)", [`Select "${cod.text}"`, `Click "${sh2.placeOrder.text}"`]);
        if (sh2.ordersPath) {
          const track = sh2.trackOrder?.selector ?? 'button:text-is("Track Order")';
          st.push({ action: "goto", url: sh2.ordersPath, tc: "J12-TRACK-ORDER" }, { action: "click", selector: track, tc: "J12-TRACK-ORDER" }, { action: "wait", ms: 2500 }, { action: "capturePanel", tab: "network", tc: "J12-TRACK-ORDER" });
          jc("J12-TRACK-ORDER", "track the order", "high", `On ${sh2.ordersPath}, "Track Order" works for the new order${sh2.trackOrder ? "" : " (button text from your instructions; it was not visible during discovery because the account had no orders)"}`, [`Open ${sh2.ordersPath}`, 'Click "Track Order"']);
        }
      }
    }
    workflows.push({ name, mode: "credentialed", steps: st });
  }

  // ---------------- 6b. navigation: each header/nav link opens its page ----------------
  const navCases = (pages: PageInfo[], state: PageInfo["state"], startPath: string | undefined, steps0: Step[]) => {
    const start = pages.find((p) => p.path === startPath && !p.requiresAuth && !p.error) ?? pages.filter((p) => !p.requiresAuth && !p.error && p.navLinks.length).sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path))[0];
    if (!start) return;
    const done = new Set<string>([start.path]);
    for (const l of start.navLinks) {
      const t = l.href; if (!t || !t.startsWith("/") || done.has(t) || pathPattern(t).includes(":id")) continue;
      const target = pages.find((p) => p.path === t); if (!target || target.requiresAuth) continue;
      done.add(t);
      const id = `NAV-${state === "logged-in" ? "IN" : "OUT"}-${slugOf(t)}`;
      workflows.push({ name: id, mode: state === "logged-in" ? "credentialed" : "public", steps: [...steps0, { action: "goto", url: start.path }, { action: "click", selector: l.selector, tc: id }, { action: "wait", ms: 1500 }, { action: "expectUrlContains", contains: t, tc: id }] });
      add({ id, page: start.path, feature: `navigation: "${l.text || t}" link`, category: "functionality", severity: "medium", mode: state === "logged-in" ? "credentialed" : "public", preconditions: [state === "logged-in" ? "logged in with the test account" : "logged out"], group: id, steps: [`Open ${start.path}`, `Click "${l.text || t}" in the navigation`], expected: `Opens ${t}`, automatedBy: [`tc:${id}`] });
    }
  };
  navCases(out, "logged-out", "/", []);
  if (canLogin) navCases(inn, "logged-in", auth.loggedIn?.landedPath ?? "/", pre);

  // ---------------- 7. APIs seen while logged out ----------------
  const seen = new Set<string>();
  for (const p of out) for (const a of p.apiCalls) {
    if (a.method !== "GET") continue;
    let host = ""; try { host = new URL(a.url).hostname; } catch { continue; }
    if (![new URL(inv.baseUrl).hostname, ...inv.allowHosts].some((h) => h === host || (h.startsWith("*.") && host.endsWith(h.slice(1))))) continue;
    const key = `${a.method} ${pathPattern(new URL(a.url).pathname)} ${host}`; if (seen.has(key) || pathPattern(new URL(a.url).pathname).includes(":id")) continue; seen.add(key);
    const nm = slugOf(new URL(a.url).pathname).slice(0, 50) || "root";
    api.push({ name: nm, method: "GET", path: a.url, expectStatus: 200, ...(a.success !== undefined ? { expectJson: { success: true } } : {}) });
    add({ id: `API-${nm}-STATUS`, page: a.url, feature: "API response", category: "functionality", severity: "high", mode: "public", preconditions: ["none"], group: "api", steps: [`GET ${a.url}`], expected: `HTTP 200${a.success !== undefined ? " with success:true" : ""}`, automatedBy: [`api:${nm}`] });
    add({ id: `API-${nm}-LATENCY`, page: a.url, feature: "API latency", category: "reliability", severity: "medium", mode: "public", preconditions: ["none"], group: "api", steps: [`GET ${a.url}`, "Measure response time"], expected: "Responds within 3 s", automatedBy: [`api-latency:${nm}`] });
  }

  // ---------------- 8. security baseline ----------------
  const hdr = (h: string, label: string, sev: Severity) => add({ id: `SEC-HDR-${h.toUpperCase()}`, page: "/", feature: `security header ${label}`, category: "security", severity: sev, mode: "public", preconditions: ["none"], group: "security", steps: ["GET / and read response headers"], expected: `${label} present`, automatedBy: [`security-header:${h}`] });
  hdr("content-security-policy", "Content-Security-Policy", "medium");
  hdr("x-frame-options", "X-Frame-Options or CSP frame-ancestors", "medium");
  hdr("x-content-type-options", "X-Content-Type-Options: nosniff", "low");
  hdr("referrer-policy", "Referrer-Policy", "low");
  if (inv.baseUrl.startsWith("https:")) hdr("hsts", "Strict-Transport-Security", "medium");
  add({ id: "SEC-POWERED-BY", page: "/", feature: "technology disclosure", category: "security", severity: "low", mode: "public", preconditions: ["none"], group: "security", steps: ["GET / and read X-Powered-By"], expected: "No X-Powered-By header", automatedBy: ["security-header:x-powered-by"] });
  add({ id: "SEC-COOKIES", page: "/", feature: "cookie flags", category: "security", severity: "medium", mode: "public", preconditions: ["none"], group: "security", steps: ["GET / and read Set-Cookie"], expected: "Cookies set HttpOnly and SameSite (and Secure on HTTPS); skipped if no cookie is set", automatedBy: ["cookie-flags:"] });

  cases.sort((a, b) => a.id.localeCompare(b.id));
  // per-case version: unchanged cases keep the baseline version, changed ones get +1, new ones start at 1
  if (o.prev) {
    const prevWf = new Map(o.prev.config.workflows.map((w) => [w.name, canonical(w)]));
    const newWf = new Map(workflows.map((w) => [w.name, canonical(w)]));
    const body = (c: CatalogCase) => canonical({ ...c, version: 0 });
    for (const c of cases) {
      const p = o.prev.cases.find((x) => x.id === c.id); if (!p) continue;
      const same = body(p) === body(c) && prevWf.get(c.group) === newWf.get(c.group);
      c.version = same ? p.version : p.version + 1;
    }
  }
  const config = { routes: [...new Set(routes)].sort(), api: api.sort((a, b) => a.name.localeCompare(b.name)), workflows: workflows.sort((a, b) => a.name.localeCompare(b.name)), retries: 1, allowHosts: [...new Set(o.allowHosts ?? inv.allowHosts)].sort() };
  const cat: Catalog = { site: inv.site, baseUrl: inv.baseUrl, version: o.version, status: "proposed", generator: GENERATOR, formulaVersion: FORMULA_VERSION, createdAt: o.createdAt, inventoryHash: inv.structureHash, inventoryFile: o.inventoryFile, account: o.account ?? inv.account, weights: { ...WEIGHTS }, config, cases, catalogHash: "" };
  cat.catalogHash = catalogHash(cat);
  return cat;
}

/** Hash of everything that defines the tests; version, status, timestamps and file names are excluded. */
export function catalogHash(c: Catalog): string {
  return sha(canonical({ site: c.site, baseUrl: c.baseUrl, generator: c.generator, formulaVersion: c.formulaVersion, inventoryHash: c.inventoryHash, weights: c.weights, config: c.config, cases: c.cases }));
}
