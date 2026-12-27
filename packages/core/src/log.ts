import { format } from "node:util";
import { redactDeep, redactText } from "./redaction.ts";

/**
 * Structured logs. QA_LOG_FORMAT=json (the default when NODE_ENV=production) writes one JSON object per line, for the
 * API and the worker alike, so a log service can search by level, request id, run or route. Otherwise plain text.
 * Everything passes through central redaction, like console output.
 */
type Level = "info" | "warn" | "error";
export const jsonLogs = () => (process.env.QA_LOG_FORMAT ?? (process.env.NODE_ENV === "production" ? "json" : "text")) === "json";
let service = "qa", named = false;
const errorOf = (e: Error) => ({ name: e.name, message: redactText(e.message), stack: redactText(e.stack ?? ""), ...((e as { code?: unknown }).code ? { code: String((e as { code?: unknown }).code) } : {}) });
const raw = { info: console.log.bind(console), warn: console.warn.bind(console), error: console.error.bind(console) };
const line = (level: Level, msg: string, fields: object) => raw[level](JSON.stringify({ time: new Date().toISOString(), level, service, msg, ...fields }));

/** One event with fields, e.g. logEvent("info", "request", { route, status, ms }). */
export function logEvent(level: Level, msg: string, fields: Record<string, unknown> = {}) {
  const f = redactDeep(Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && !(v instanceof Error)))), errs = Object.fromEntries(Object.entries(fields).filter(([, v]) => v instanceof Error).map(([k, v]) => [k, errorOf(v as Error)]));
  if (jsonLogs()) line(level, redactText(msg), { ...f, ...errs });
  else raw[level](`[${service}] ${redactText(msg)}${Object.entries(f).map(([k, v]) => ` ${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("")}${Object.values(errs).map((e) => `\n${e.stack || e.message}`).join("")}`);
}
/** Names this process in its logs; with JSON logs on, console.log/warn/error write the same JSON lines. Call before redactConsole(). */
export function structuredConsole(name: string) {
  if (named) return; named = true; service = name; // the worker loaded into the API process keeps the API's name
  if (!jsonLogs()) return;
  for (const [k, level] of [["log", "info"], ["info", "info"], ["warn", "warn"], ["error", "error"]] as const) {
    console[k] = (...args: unknown[]) => {
      const err = args.find((a): a is Error => a instanceof Error), rest = args.filter((a) => a !== err);
      line(level, redactText(format(...rest)) || err?.message || "", err ? { err: errorOf(err) } : {});
    };
  }
}
