import nodemailer from "nodemailer";

/**
 * E-mail the app itself sends (password reset links, alerts). Off until QA_SMTP_URL is set, for example
 * smtp://user:password@mail.example.com:587 (smtps:// for port 465); QA_MAIL_FROM is the sender.
 */
export const mailOn = () => !!process.env.QA_SMTP_URL;

export async function sendMail(m: { to: string | string[]; subject: string; text: string }): Promise<void> {
  if (!process.env.QA_SMTP_URL) throw new Error("e-mail is not set up (QA_SMTP_URL)");
  const t = nodemailer.createTransport({ url: process.env.QA_SMTP_URL, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });
  try { await t.sendMail({ from: process.env.QA_MAIL_FROM || "Agentic QA <qa@localhost>", to: m.to, subject: m.subject.replace(/\s+/g, " ").slice(0, 200), text: m.text }); }
  finally { t.close(); }
}
