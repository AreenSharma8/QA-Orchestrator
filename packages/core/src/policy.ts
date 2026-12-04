/**
 * Action policy: every action a run takes on a site is one of
 *   read     looks only (scroll, hover, a verdict, an on-site page)
 *   safe     changes page state in a way a tester does all day (click a link or button, type into a field)
 *   risky    has a real-world effect, allowed only with an approval granted for the run (a Cash on Delivery test order)
 *   blocked  never: pay, enter payment details, delete or deactivate, log out, leave the site
 * The runner asks decide() before carrying out any action the AI proposes; the model cannot change the approvals (they
 * come from the tester's answers when the session was planned), so it cannot talk its way past a refusal.
 */
export type ActionClass = "read" | "safe" | "risky" | "blocked";
/** Approvals a run can carry. "cod-order": the tester opted in to one Cash on Delivery test order. */
export type Approval = "cod-order";

export const PLACE_ORDER = /place\s*(the\s*|your\s*)?order|confirm\s*(the\s*)?order|complete\s*(the\s*)?(order|purchase)/i;
export const COD = /cash\s*on\s*delivery|\bcod\b|pay\s*on\s*delivery/i;
export const OTHER_PAYMENT = /stripe|razorpay|paypal|card|upi|net\s*banking|wallet/i;
export const IRREVERSIBLE = /\b(place\s*(the\s*)?order|pay(\s*now)?|buy\s*now|confirm\s*(order|payment|purchase)|complete\s*(purchase|order|payment)|checkout\s*now|delete\s*account|deactivate)\b/i;
export const LOGOUT = /\b(log\s*out|sign\s*out)\b/i;
/** Payment fields are never filled, whoever supplies the value. */
export const PAYMENT_FIELD = /card|cc-?(num|csc|exp)|cvv|cvc|security code|expir|upi|vpa|iban|routing|account.?number|ifsc|sort.?code/i;
export const isIrreversible = (text: string) => IRREVERSIBLE.test(text);

export type ProposedAction =
  | { type: "click"; desc: string; href?: string }
  | { type: "fill"; desc: string; fieldType?: string }
  | { type: "goto"; url: string }
  | { type: "hover" | "scroll" | "verdict" | "done" | "give_up"; desc?: string };
export interface PolicyContext {
  /** Whether a URL is on the site under test (same host or a subdomain). */
  onSite: (url: string) => boolean;
  approvals: readonly Approval[];
  /** Cash on Delivery is the selected payment method on this page (a COD order needs it). */
  codChosen?: boolean;
}
export interface Decision { class: ActionClass; allowed: boolean; reason?: string; rule: string }

const allow = (cls: ActionClass, rule: string): Decision => ({ class: cls, allowed: true, rule });
const refuse = (cls: ActionClass, rule: string, reason: string): Decision => ({ class: cls, allowed: false, rule, reason });
const external = (href: string | undefined, ctx: PolicyContext) => !!href && !/^(javascript:|#)/.test(href) && !ctx.onSite(href);

/** Classifies an action and says whether this run may carry it out (and if not, why, in words shown to the tester). */
export function decide(a: ProposedAction, ctx: PolicyContext): Decision {
  switch (a.type) {
    case "scroll": case "hover": case "verdict": case "done": case "give_up": return allow("read", a.type);
    case "goto": return ctx.onSite(a.url) ? allow("read", "goto-on-site") : refuse("blocked", "leave-scope", "goto must stay on the site");
    case "fill":
      if (PAYMENT_FIELD.test(a.desc)) return refuse("blocked", "payment-field", "payment details are never entered (card, UPI, bank)");
      return allow("safe", "fill");
    case "click": {
      if (LOGOUT.test(a.desc)) return refuse("blocked", "logout", "logging out would end the test account's session for the rest of the run");
      if (PLACE_ORDER.test(a.desc)) {
        if (!ctx.approvals.includes("cod-order")) return refuse("risky", "order-not-approved", "placing orders is off for this run (after it ends, type \"rerun and place the order\" in the chat to allow a Cash on Delivery test order)");
        if (!ctx.codChosen) return refuse("risky", "order-without-cod", "there is no Cash on Delivery option on this page, and an order may only be placed with Cash on Delivery");
        return allow("risky", "cod-order");
      }
      if (isIrreversible(a.desc)) return refuse("blocked", "irreversible", "looks irreversible");
      if (external(a.href, ctx)) return refuse("blocked", "leave-scope", "link leaves the site");
      return allow("safe", "click");
    }
  }
}
