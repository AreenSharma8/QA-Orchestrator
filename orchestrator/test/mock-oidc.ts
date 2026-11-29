import http from "node:http";
import crypto from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

/**
 * Minimal OpenID Connect provider for tests: discovery, authorize (auto-consent), token (checks PKCE), JWKS.
 * The test chooses who signs in with ?login_hint=<email>; `opts` can make it misbehave.
 */
export interface MockUser { sub: string; email: string; name: string; email_verified: boolean }
export async function startMockOidc(users: Record<string, MockUser>, opts: { wrongNonce?: boolean; wrongAudience?: boolean } = {}) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { user: MockUser; nonce: string; challenge: string; clientId: string; redirect: string }>();
  let issuer = "";
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, issuer);
    const json = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (u.pathname === "/.well-known/openid-configuration") return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], id_token_signing_alg_values_supported: ["RS256"] });
    if (u.pathname === "/jwks") return json(200, { keys: [jwk] });
    if (u.pathname === "/authorize") {
      const q = u.searchParams, user = users[q.get("login_hint") ?? ""];
      const redirect = new URL(q.get("redirect_uri")!);
      if (!user) { redirect.search = new URLSearchParams({ error: "access_denied", error_description: "unknown test user", state: q.get("state")! }).toString(); }
      else {
        if (q.get("code_challenge_method") !== "S256") return json(400, { error: "pkce required" });
        const code = crypto.randomBytes(12).toString("hex");
        codes.set(code, { user, nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, clientId: q.get("client_id")!, redirect: q.get("redirect_uri")! });
        redirect.search = new URLSearchParams({ code, state: q.get("state")! }).toString();
      }
      res.writeHead(302, { location: redirect.toString() }); return res.end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      let body = ""; for await (const c of req) body += c;
      const f = new URLSearchParams(body), c = codes.get(f.get("code") ?? "");
      if (!c) return json(400, { error: "invalid_grant" });
      codes.delete(f.get("code")!);
      const challenge = crypto.createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url");
      if (challenge !== c.challenge || f.get("redirect_uri") !== c.redirect || f.get("client_id") !== c.clientId) return json(400, { error: "invalid_grant", error_description: "pkce/redirect/client mismatch" });
      const id_token = await new SignJWT({ email: c.user.email, email_verified: c.user.email_verified, name: c.user.name, nonce: opts.wrongNonce ? "tampered" : c.nonce })
        .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(issuer).setSubject(c.user.sub).setAudience(opts.wrongAudience ? "someone-else" : c.clientId)
        .setIssuedAt().setExpirationTime("5m").sign(privateKey);
      return json(200, { access_token: "x", token_type: "Bearer", id_token });
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { issuer, opts, close: () => new Promise<void>((r) => server.close(() => r())) };
}
