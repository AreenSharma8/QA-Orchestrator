#!/usr/bin/env node
/**
 * Production updates with automatic rollback (docker-compose.prod.yml). Needs Docker and Node, nothing else.
 *
 *   node scripts/deploy.mjs             build this checkout, back up the database, switch over, check; back to the
 *                                       previous version by itself if the new one does not become healthy
 *   node scripts/deploy.mjs rollback    back to the version before the current one
 *   node scripts/deploy.mjs status      versions and containers
 *
 * Versions are image tags (the commit). Database changes only add things, so the previous version works with a newer
 * database; the backup taken before each update is for everything else.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";

const FILE = process.env.QA_COMPOSE_FILE ?? "docker-compose.prod.yml", ENV = process.env.QA_ENV_FILE ?? ".env.production", STATE = process.env.QA_DEPLOY_STATE ?? ".deploy/versions.json";
const APP = ["egress", "browser", "api", "worker", "web"], WAIT_S = Number(process.env.QA_DEPLOY_WAIT_S ?? 240);
const say = (m) => console.log(`[deploy] ${m}`);
const die = (m) => { console.error(`[deploy] ${m}`); process.exit(1); };
const out = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const compose = (version, args, quiet = false) => spawnSync("docker", ["compose", "--env-file", ENV, "-f", FILE, ...args], { stdio: quiet ? "pipe" : "inherit", encoding: "utf8", env: { ...process.env, VERSION: version } });
const state = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { return { current: null, previous: null }; } };
const save = (s) => { fs.mkdirSync(STATE.replace(/[^/\\]+$/, "") || ".", { recursive: true }); fs.writeFileSync(STATE, JSON.stringify({ ...s, at: new Date().toISOString() }, null, 2)); };
const haveImages = (v) => ["qa-app", "qa-web"].every((i) => spawnSync("docker", ["image", "inspect", `${i}:${v}`], { stdio: "ignore" }).status === 0);

/** Switches the app containers to a version and waits until every one of them reports healthy. */
function switchTo(version) {
  // The backup service is started too, but does not decide: its health is about the last backup, not about this version.
  if (compose(version, ["up", "-d", "--no-build", "--wait", "--wait-timeout", String(WAIT_S), "proxy", ...APP]).status === 0) {
    if (compose(version, ["up", "-d", "--no-build", "backup"]).status !== 0) say("WARNING: the backup service did not start");
    return true;
  }
  say(`version ${version} did not become healthy; its last log lines:`);
  compose(version, ["logs", "--tail", "25", ...APP]);
  return false;
}

if (!fs.existsSync(ENV)) die(`${ENV} is missing: copy .env.production.example and fill it in`);
const cmd = process.argv[2] ?? "deploy", s = state();
if (cmd === "status") {
  say(`current: ${s.current ?? "none"}, previous: ${s.previous ?? "none"}`);
  compose(s.current ?? "none", ["ps"]);
} else if (cmd === "rollback") {
  if (!s.previous) die("there is no previous version to go back to");
  if (!haveImages(s.previous)) die(`the images of version ${s.previous} are no longer on this server`);
  say(`going back from ${s.current} to ${s.previous}`);
  if (!switchTo(s.previous)) die("the previous version did not become healthy either; see the log above");
  save({ current: s.previous, previous: s.current }); say(`running ${s.previous}`);
} else if (cmd === "deploy") {
  let version = process.env.QA_DEPLOY_VERSION;
  if (!version) { version = out("git", ["rev-parse", "--short=12", "HEAD"]); if (out("git", ["status", "--porcelain"])) version += `-dirty-${Date.now()}`; }
  if (!/^[\w][\w.-]{0,100}$/.test(version)) die("the version may hold letters, digits, dot, - and _");
  if (!haveImages(version)) { say(`building ${version}`); if (compose(version, ["build", "api", "web"]).status !== 0) die("the build failed; nothing was changed"); }
  if (s.current) {
    say("backing up the database first");
    if (compose(s.current, ["exec", "-T", "backup", "sh", "/backup.sh", "once"]).status !== 0) die("the backup failed; nothing was changed");
  }
  say(`switching to ${version}`);
  if (switchTo(version)) {
    save(version === s.current ? s : { current: version, previous: s.current }); say(`running ${version}`);
  } else if (s.current && s.current !== version && haveImages(s.current)) {
    say(`going back to ${s.current}`);
    if (!switchTo(s.current)) die(`version ${s.current} did not come back either; see the log above`);
    die(`version ${version} was not deployed; ${s.current} is running again`);
  } else die("this was the first version, so there is nothing to go back to");
} else die("usage: deploy.mjs [deploy|rollback|status]");
