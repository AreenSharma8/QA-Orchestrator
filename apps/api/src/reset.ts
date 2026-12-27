import { audit, db } from "@qa/data/db.ts";
import { mailOn, sendMail } from "@qa/data/mail.ts";
import { hashPassword, newToken, passwordProblem, sha256 } from "@qa/core/security.ts";
import { appOrigin } from "./auth.ts";

/**
 * Forgotten passwords: a link that works once, for an hour. Only its hash is stored. The token is in the link's
 * fragment (#), which browsers never send, so it is in no server log. Accounts without a password (single sign-on only)
 * get no link: it would give them a second way in.
 */
const VALID_MIN = 60;

/** A new link for this address (older ones stop working), or undefined when there is no such account with a password. */
export async function resetLink(email: string): Promise<{ userId: string; link: string } | undefined> {
  const u = (await db().query("SELECT id FROM app_users WHERE email=$1 AND active AND password_hash IS NOT NULL", [email])).rows[0] as { id: string } | undefined;
  if (!u) return undefined;
  const token = newToken();
  await db().query(`INSERT INTO app_password_resets(user_id, token_hash, expires_at) VALUES ($1,$2, now() + make_interval(mins => $3))
    ON CONFLICT (user_id) DO UPDATE SET token_hash=EXCLUDED.token_hash, expires_at=EXCLUDED.expires_at, created_at=now()`, [u.id, sha256(token), VALID_MIN]);
  return { userId: u.id, link: `${appOrigin()}/reset#token=${token}` };
}

/** Sends the link. The caller answers the same, without waiting, whether or not the account exists. */
export async function sendReset(email: string): Promise<void> {
  if (!mailOn()) return;
  const r = await resetLink(email);
  if (!r) return;
  await sendMail({ to: email, subject: "Reset your Agentic QA password",
    text: `Someone asked to reset the password of this Agentic QA account.\n\nChoose a new password (the link works once, for ${VALID_MIN} minutes):\n${r.link}\n\nIf this was not you, ignore this message: your password stays as it is.\n` });
  await audit(null, r.userId, "password.reset.sent");
}

/** Sets the new password, uses the link up and signs the account out everywhere. */
export async function resetPassword(token: string, next: string): Promise<string> {
  const p = passwordProblem(next);
  if (p) throw Object.assign(new Error(p), { status: 400 }); // before the link is used, so it still works
  const c = await db().connect();
  try {
    await c.query("BEGIN");
    const r = (await c.query("DELETE FROM app_password_resets r USING app_users u WHERE r.token_hash=$1 AND r.expires_at > now() AND u.id=r.user_id AND u.active RETURNING r.user_id", [sha256(token)])).rows[0] as { user_id: string } | undefined;
    if (!r) throw Object.assign(new Error("This link has expired or was already used. Ask for a new one."), { status: 400 });
    await c.query("UPDATE app_users SET password_hash=$2, must_change_password=false WHERE id=$1", [r.user_id, hashPassword(next)]);
    await c.query("DELETE FROM app_auth_sessions WHERE user_id=$1", [r.user_id]);
    await c.query("COMMIT");
    await audit(null, r.user_id, "password.reset");
    return r.user_id;
  } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
}
