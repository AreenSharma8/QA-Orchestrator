// Seeded static-analysis findings (do not use in real code).
const API_KEY = "AKIAIOSFODNN7EXAMPLE"; // BUG(security): hardcoded secret-looking value (AWS documentation example, not a real key)

export function legacyTotal(items) {
  // BUG(functionality): ignores quantity
  return items.reduce((s, i) => s + i.price, 0);
}

export function runUserExpr(expr) {
  return eval(expr); // BUG(security): eval on input
}

export const key = API_KEY;
