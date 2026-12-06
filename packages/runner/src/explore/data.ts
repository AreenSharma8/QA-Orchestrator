import { Faker, allLocales, base, en, type LocaleDefinition } from "@faker-js/faker";

/**
 * Explore step 4: test data for forms. Values come from Faker, seeded per run, so a run can be replayed with exactly
 * the same data. The model never writes a value: classification says what KIND of value a field takes (field_email,
 * field_phone, ...) and this module produces it.
 *
 * - One email per run and fill: `qa-<run>+<n>@<domain>` (QA_TEST_EMAIL_DOMAIN, default example.com), so accounts made
 *   by a run are recognisable and never collide with a real person's address.
 * - One password per run (every password and "confirm password" field gets the same one), long and with each kind of
 *   character, so sign-up rules accept it.
 * - Locale-aware names, phones, addresses and pincodes (default en_IN); Indian phones are 10 digits and pincodes 6.
 */
export type FieldKind =
  | "email" | "password" | "name" | "first_name" | "last_name" | "phone" | "address" | "city" | "pincode"
  | "date" | "number" | "search" | "text" | "coupon";

export interface Fill { element: string; kind: FieldKind; value: string; secret?: boolean }

const KIND_BY_INTENT: Record<string, FieldKind> = {
  field_email: "email", field_password: "password", field_name: "name", field_phone: "phone", field_address: "address",
  field_pincode: "pincode", field_date: "date", field_number: "number", field_text: "text", search_input: "search", apply_coupon: "coupon",
};

/** The kind of value a field takes: from its intent (step 3) first, then from what the field itself says. */
export function kindOf(f: { intent?: string; type?: string; name?: string; attrs?: { name?: string; placeholder?: string; id?: string } }): FieldKind {
  if (f.intent && KIND_BY_INTENT[f.intent]) return KIND_BY_INTENT[f.intent];
  const t = (f.type ?? "").toLowerCase(), hay = `${f.name ?? ""} ${f.attrs?.name ?? ""} ${f.attrs?.placeholder ?? ""} ${f.attrs?.id ?? ""}`.toLowerCase();
  if (t === "email" || /e-?mail/.test(hay)) return "email";
  if (t === "password" || /pass(word|code)/.test(hay)) return "password";
  if (t === "tel" || /phone|mobile/.test(hay)) return "phone";
  if (t === "search" || /search/.test(hay)) return "search";
  if (t === "number") return "number";
  if (t === "date") return "date";
  if (/first.?name|given/.test(hay)) return "first_name";
  if (/last.?name|surname|family/.test(hay)) return "last_name";
  if (/pin.?code|zip|postal/.test(hay)) return "pincode";
  if (/city|town/.test(hay)) return "city";
  if (/address|street/.test(hay)) return "address";
  if (/name/.test(hay)) return "name";
  if (/coupon|promo|voucher/.test(hay)) return "coupon";
  return "text";
}

export class TestData {
  readonly seed: number;
  readonly locale: string;
  private f: Faker;
  private n = 0;
  private password: string;
  private run: string;
  private domain: string;
  constructor(o: { seed?: number; locale?: string; emailDomain?: string } = {}) {
    this.seed = o.seed ?? Math.floor(Math.random() * 2 ** 31);
    this.locale = o.locale ?? "en_IN";
    const loc = (allLocales as Record<string, LocaleDefinition>)[this.locale];
    if (!loc) throw new Error(`unknown locale "${this.locale}" (examples: en_IN, en_US, en_GB, de, fr, hi)`);
    this.f = new Faker({ locale: [loc, en, base] });
    this.f.seed(this.seed);
    this.run = this.seed.toString(36).padStart(6, "0").slice(-6);
    this.domain = o.emailDomain ?? process.env.QA_TEST_EMAIL_DOMAIN?.trim() ?? "example.com";
    // Long, with lower and upper case, a digit and a symbol: accepted by the usual sign-up rules.
    this.password = `${this.f.string.alpha({ length: 1, casing: "upper" })}${this.f.string.alpha({ length: 6, casing: "lower" })}${this.f.string.numeric(3)}!${this.f.string.alpha({ length: 3, casing: "upper" })}`;
  }

  private acct?: { name: string; first: string; last: string; email: string; password: string };
  /** The run's own test account (for signing up and then logging in): the same values every time it is asked for. */
  account() {
    if (!this.acct) { const first = this.f.person.firstName(), last = this.f.person.lastName(); this.acct = { name: `${first} ${last}`, first, last, email: `qa-${this.run}+account@${this.domain}`, password: this.password }; }
    return this.acct;
  }

  /** A value for a field of this kind. Each call moves the seeded generator on (so the sequence is replayable). */
  value(kind: FieldKind): string {
    const f = this.f, india = this.locale === "en_IN";
    switch (kind) {
      case "email": return `qa-${this.run}+${++this.n}@${this.domain}`;
      case "password": return this.password;
      case "name": return f.person.fullName();
      case "first_name": return f.person.firstName();
      case "last_name": return f.person.lastName();
      case "phone": if (process.env.QA_TEST_PHONE?.trim()) return process.env.QA_TEST_PHONE.trim(); return india ? `${f.helpers.arrayElement(["9", "8", "7", "6"])}${f.string.numeric(9)}` : f.phone.number({ style: "national" });
      case "address": return f.location.streetAddress();
      case "city": return f.location.city();
      case "pincode": return india ? `${f.number.int({ min: 1, max: 8 })}${f.string.numeric(5)}` : f.location.zipCode().replace(/\s+/g, "");
      case "date": return f.date.past({ years: 20, refDate: new Date("2026-01-01") }).toISOString().slice(0, 10);
      case "number": return String(f.number.int({ min: 1, max: 9 }));
      case "search": return f.commerce.product();
      case "coupon": return `TEST${f.string.alphanumeric({ length: 4, casing: "upper" })}`;
      case "text": return f.lorem.words(3);
    }
  }
}
