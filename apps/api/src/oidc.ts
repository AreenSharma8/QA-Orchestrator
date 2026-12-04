import crypto from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { db, audit } from "@qa/data/db.ts";
import { appOrigin, normEmail } from "./auth.ts";
import { newToken } from "@qa/core/security.ts";

/** OpenID Connect single sign-on (authorization code + PKCE). Configured with OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET. */
export const ssoEnabled = () => !!(process.env.OIDC_ISSUER && process.env.OIDC_CLIENT_ID);
export const ssoLabel = () => process.env.OIDC_LABEL ?? "Single sign-on";
const redirectUri = () => `${appOrigin()}/api/auth/sso/callback`;

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string }
let cached: { at: number; d: Discovery; jwks: ReturnType<typeof createRemoteJWKSet> } | undefined;
async function discovery() {
  if (cached && Date.now() - cached.at < 3600_000) return cached;
  const iss = process.env.OIDC_ISSUER!.replace(/\/$/, "");
  const r = await fetch(`${iss}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`OIDC discovery failed: HTTP ${r.status}`);
  const d = (await r.json()) as Discovery;
  if (d.issuer.replace(/\/$/, "") !== iss) throw new Error("OIDC discovery issuer mismatch");
  cached = { at: Date.now(), d, jwks: createRemoteJWKSet(new URL(d.jwks_uri)) };
  return cached;
}
export const resetSsoCache = () => { cached = undefined; };

export async function ssoStartUrl(): Promise<string> {
  const { d } = await discovery();
  const state = newToken(), nonce = newToken(), verifier = newToken() + newToken();
  await db().query("DELETE FROM app_oidc_states WHERE created_at < now() - interval '10 minutes'");
  await db().query("INSERT INTO app_oidc_states(state,nonce,code_verifier) VALUES ($1,$2,$3)", [state, nonce, verifier]);
  const u = new URL(d.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: "code", client_id: process.env.OIDC_CLIENT_ID!, redirect_uri: redirectUri(), scope: "openid email profile",
    state, nonce, code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  }).toString();
  return u.toString();
}

/** Exchanges the code, verifies the ID token and returns the local user id. Unknown people must be invited first. */
export async function ssoCallback(code: string, state: string): Promise<string> {
  const st = (await db().query("DELETE FROM app_oidc_states WHERE state=$1 AND created_at > now() - interval '10 minutes' RETURNING nonce, code_verifier", [state])).rows[0];
  if (!st) throw Object.assign(new Error("sign-in expired or was already used; try again"), { status: 400 });
  const { d, jwks } = await discovery();
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri(), client_id: process.env.OIDC_CLIENT_ID!, code_verifier: st.code_verifier });
  if (process.env.OIDC_CLIENT_SECRET) body.set("client_secret", process.env.OIDC_CLIENT_SECRET);
  const r = await fetch(d.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw Object.assign(new Error(`token exchange failed: HTTP ${r.status}`), { status: 502 });
  const tok = (await r.json()) as { id_token?: string };
  if (!tok.id_token) throw Object.assign(new Error("identity provider returned no id_token"), { status: 502 });
  const { payload } = await jwtVerify(tok.id_token, jwks, { issuer: d.issuer, audience: process.env.OIDC_CLIENT_ID!, clockTolerance: 30 });
  if (payload.nonce !== st.nonce) throw Object.assign(new Error("nonce mismatch"), { status: 400 });
  const sub = String(payload.sub ?? ""), email = normEmail(payload.email), name = String(payload.name ?? email);
  if (!sub) throw Object.assign(new Error("id_token has no subject"), { status: 400 });

  const bySub = (await db().query("SELECT id, active FROM app_users WHERE sso_issuer=$1 AND sso_subject=$2", [d.issuer, sub])).rows[0];
  if (bySub) { if (!bySub.active) throw Object.assign(new Error("account disabled"), { status: 403 }); return bySub.id; }
  // First SSO sign-in: link to an invited account with the same, provider-verified email.
  if (!email || payload.email_verified !== true) throw Object.assign(new Error("your identity provider did not return a verified email"), { status: 403 });
  const byEmail = (await db().query("SELECT id, sso_subject, active FROM app_users WHERE email=$1", [email])).rows[0];
  if (!byEmail || !byEmail.active) throw Object.assign(new Error("no account for this email; ask a workspace admin to invite you"), { status: 403 });
  if (byEmail.sso_subject) throw Object.assign(new Error("this account is linked to a different SSO identity"), { status: 403 });
  await db().query("UPDATE app_users SET sso_issuer=$2, sso_subject=$3, name=COALESCE(NULLIF(name,''),$4) WHERE id=$1", [byEmail.id, d.issuer, sub, name]);
  await audit(null, byEmail.id, "sso.link", { issuer: d.issuer });
  return byEmail.id;
}
