import type { ApiCheck, Category, Severity, Step } from "../types.ts";

// ---------------- discovery inventory ----------------
export interface FieldInfo { tag: string; type: string; name: string; id: string; placeholder: string; label: string; required: boolean; selector: string; options?: string[] }
export interface ClickableInfo { text: string; selector: string; href?: string }
export type FormKind = "login" | "signup" | "search" | "address" | "newsletter" | "contact" | "other";
export interface FormInfo { kind: FormKind; selector: string; fields: FieldInfo[]; submit?: ClickableInfo; revealedBy?: string }
export interface ApiCall { method: string; url: string; status: number; ms: number; jsonKeys?: string[]; success?: unknown }
export interface Observation { posts: ApiCall[]; validation: { invalid: string[]; alerts: string[] }; landedPath: string; newText?: string[]; evidence?: string } // newText: lines that appeared on the page after the submit

export interface PageInfo {
  state: "logged-out" | "logged-in";
  path: string;               // path that was requested (query and hash removed)
  pattern: string;            // path with id-like segments collapsed to ":id"
  landedPath: string;         // where the browser ended up (redirects)
  status: number;
  title: string; h1: string; purpose: string;
  requiresAuth: boolean;      // logged-out request was redirected to a login page
  forms: FormInfo[];
  buttons: ClickableInfo[]; links: ClickableInfo[]; navLinks: ClickableInfo[];
  selects: FieldInfo[]; checkboxes: FieldInfo[];
  productLinks: string[];     // product-detail paths in DOM order
  dynamic: { detected: boolean; notes: string[] };
  apiCalls: ApiCall[];
  linkedFrom: string[];
  depth: number;
  evidence: { screenshot: string; dom: string };
  error?: string;
  /** Page-state fingerprint: state + forms, buttons, controls and the patterns of every link. Equal fingerprints mean the
   *  same page state (and the same ways out), so its links are not explored twice. */
  fingerprint?: string;
  sameAs?: string;             // an earlier page with the same fingerprint: this one's links were not explored again
}

/** One way from a page to another: the raw material of the flow catalog. */
export interface FlowEdge { state: PageInfo["state"]; from: string; to: string; via: "link" | "redirect" | "form" | "button"; label?: string }
/** How much exploration was allowed, how much was used, and what stopped it. */
export interface ExplorationBudget {
  limits: { maxPages: number; maxDepth: number; maxSeconds: number; maxActions: number };
  used: { pages: number; actions: number; seconds: number };
  exhausted?: string;          // which limit ran out (exploration stopped early)
  skippedSameState: number;    // pages whose links were not explored because an earlier page had the same fingerprint
}

export interface AuthInfo {
  loginPath?: string;
  login?: FormInfo; signup?: FormInfo;
  loginApi?: string; signupApi?: string;          // path fragments of the POST calls the forms make
  emptyLogin?: Observation; badEmailLogin?: Observation; emptySignup?: Observation;
  loggedIn?: { ok: boolean; landedPath: string; note: string };
}

export interface ShopFlow {
  statePath?: string;          // page (and state) where products were listed
  state?: PageInfo["state"];
  productLinkPrefix?: string;  // e.g. "/product/"
  productPath?: string; productName?: string;
  variants?: { label: string; options: ClickableInfo[] };
  addToCart?: ClickableInfo;
  cartCount?: { selector: string; before?: number; afterNoVariant?: number; after?: number };
  noVariantBlocked?: boolean; noVariantMessage?: string;
  cartPath?: string; cartHasProduct?: boolean; cartRemove?: ClickableInfo;
  totals?: { subtotal?: number; shipping?: number; total?: number };
  checkout?: ClickableInfo; checkoutPath?: string;
  addressFields?: FieldInfo[];
  paymentOptions?: ClickableInfo[];
  placeOrder?: ClickableInfo;      // recorded, never clicked by discovery
  ordersPath?: string; trackOrder?: ClickableInfo;
  notes: string[];
}

export interface Inventory {
  site: string; baseUrl: string; discoveredAt: string; tool: string; account?: string;
  limits: { maxPages: number; maxDepth: number };
  allowHosts: string[];
  pages: PageInfo[];
  auth: AuthInfo;
  shop?: ShopFlow;
  blockedHosts: string[];
  /** Page states seen during exploration (validation errors, empty/populated cart, logged-in landing...). Not part of the structure hash. */
  states: { page: string; state: string; note: string; evidence?: string }[];
  ignored: string[];   // paths skipped on the user's instruction (clarifications.json)
  questions: string[];
  structureHash: string;
  evidenceDir: string;
  /** Page-to-page edges seen while exploring (links, redirects, form submits, shop buttons). Not part of the structure hash. */
  flows?: FlowEdge[];
  budget?: ExplorationBudget;
  /** Where the login credentials came from: "test data (<account>)" or "vault (<names>)". Never the values. */
  credentialSource?: string;
}

// ---------------- test-case catalog ----------------
export interface CatalogCase {
  id: string; version: number;
  page: string; feature: string; category: Category; severity: Severity; weight: number;
  mode: "public" | "credentialed";
  preconditions: string[]; steps: string[]; expected: string;
  group: string;               // workflow name, "route:<path>", "api" or "security": used to tell blocked from skipped
  automatedBy: string[];       // executed-check names; "x:" = prefix match
  dynamic?: boolean;           // the page showed changing content during discovery
}
export interface CatalogWorkflow { name: string; mode: "public" | "credentialed"; negative?: boolean; steps: Step[] }
export interface Catalog {
  site: string; baseUrl: string; version: number; status: "proposed" | "approved";
  generator: string; formulaVersion: string; createdAt: string;
  inventoryHash: string; inventoryFile: string; account?: string;
  weights: Record<Severity, number>;
  config: { routes: string[]; api: ApiCheck[]; workflows: CatalogWorkflow[]; retries: number; allowHosts: string[] };
  cases: CatalogCase[];
  catalogHash: string;
}

// ---------------- run outcomes ----------------
export type CaseStatus = "passed" | "failed" | "blocked" | "skipped" | "flaky" | "inconclusive";
export interface CaseOutcome { id: string; status: CaseStatus; actual: string; evidence: string[] }
