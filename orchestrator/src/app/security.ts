import crypto from "node:crypto";

// ---------------- passwords (scrypt, per-user salt) ----------------
const N = 16384, R = 8, P = 1, LEN = 32;
export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, LEN, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${h.toString("base64url")}`;
}
export function verifyPassword(pw: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const [alg, n, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt") return false;
  const h = crypto.scryptSync(pw, Buffer.from(salt, "base64url"), LEN, { N: Number(n), r: Number(r), p: Number(p) });
  const want = Buffer.from(hash, "base64url");
  return want.length === h.length && crypto.timingSafeEqual(want, h);
}
/** At least 10 characters with a letter and a digit. */
export function passwordProblem(pw: string): string | undefined {
  if (typeof pw !== "string" || pw.length < 10) return "Password must be at least 10 characters";
  if (!/[a-z]/i.test(pw) || !/\d/.test(pw)) return "Password must contain a letter and a digit";
  return undefined;
}

// ---------------- tokens ----------------
export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const newId = (prefix: string) => `${prefix}_${crypto.randomBytes(9).toString("base64url")}`;

// ---------------- vault (AES-256-GCM) ----------------
function vaultKey(): Buffer {
  const k = process.env.QA_VAULT_KEY ?? "";
  const buf = /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, "hex") : Buffer.from(k, "base64");
  if (buf.length !== 32) throw new Error("QA_VAULT_KEY must be 32 bytes (64 hex characters or base64); the vault cannot be used without it");
  return buf;
}
export function encryptSecret(plain: string, aad: string): { iv: string; ciphertext: string; tag: string } {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", vaultKey(), iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), ciphertext: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
export function decryptSecret(x: { iv: string; ciphertext: string; tag: string }, aad: string): string {
  const d = crypto.createDecipheriv("aes-256-gcm", vaultKey(), Buffer.from(x.iv, "base64"));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(x.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(x.ciphertext, "base64")), d.final()]).toString("utf8");
}
/** Masked preview shown in the UI; never enough to recover the value. */
export function mask(v: string, kind: string): string {
  if (kind === "password" || kind === "token") return "•".repeat(8);
  if (v.includes("@")) { const [u, d] = v.split("@"); return `${u.slice(0, 1)}•••@${d.slice(0, 1)}•••${d.includes(".") ? d.slice(d.lastIndexOf(".")) : ""}`; }
  return v.length <= 2 ? "••" : `${v.slice(0, 1)}•••${v.slice(-1)}`;
}

// ---------------- cookies ----------------
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) { const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
export function cookie(name: string, value: string, o: { maxAgeS?: number; secure?: boolean } = {}): string {
  return [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", ...(o.secure ? ["Secure"] : []), ...(o.maxAgeS !== undefined ? [`Max-Age=${o.maxAgeS}`] : [])].join("; ");
}
