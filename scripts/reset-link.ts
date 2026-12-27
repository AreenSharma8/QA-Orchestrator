/**
 * Prints a password reset link, for an installation without e-mail (run it on the server):
 *   npm run reset:link -- person@example.com
 */
import { closeDb, migrate } from "@qa/data/db.ts";
import { normEmail } from "../apps/api/src/auth.ts";
import { resetLink } from "../apps/api/src/reset.ts";

const email = normEmail(process.argv[2]);
if (!email) throw new Error("usage: npm run reset:link -- person@example.com");
await migrate();
const r = await resetLink(email);
console.log(r ? `Open within an hour (works once):\n${r.link}` : "No active account with a password has this address.");
await closeDb();
