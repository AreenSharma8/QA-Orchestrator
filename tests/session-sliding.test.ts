import assert from "node:assert/strict";
import { test } from "node:test";
import { nextExpiry } from "../apps/api/src/auth.ts";

/** Sessions slide with use, are written at most every 15 minutes, and never outlive the absolute limit. */
test("a session in use is extended; idle and absolute limits hold", () => {
  const H = 3600_000, idle = 72 * 3600, max = 14 * 86400;
  const created = new Date("2026-12-14T08:00:00Z"), first = new Date(created.getTime() + 72 * H);
  // 10 hours later, still using the app: extended to 72 h from now (the old fixed 12 h would have signed out at 20:00).
  const now = new Date(created.getTime() + 10 * H);
  assert.equal(nextExpiry(created, first, now, idle, max)?.toISOString(), new Date(now.getTime() + 72 * H).toISOString());
  // A minute later: no write (within 15 minutes of the last extension).
  const ext = nextExpiry(created, first, now, idle, max)!;
  assert.equal(nextExpiry(created, ext, new Date(now.getTime() + 60_000), idle, max), undefined);
  // Day 13: capped at 14 days after sign-in.
  const late = new Date(created.getTime() + 13 * 24 * H);
  assert.equal(nextExpiry(created, new Date(late.getTime() + H), late, idle, max)?.toISOString(), new Date(created.getTime() + 14 * 24 * H).toISOString());
});
