import fs from "node:fs";
import { redactConsole } from "@qa/core/redaction.ts";
import { structuredConsole } from "@qa/core/log.ts";
import { serve } from "./server.ts";

/** API entry point: `npm run serve -- --port 8080`. Loads ./.env (git-ignored); real environment variables win. */
try { if (fs.existsSync(".env")) process.loadEnvFile(".env"); } catch (e) { console.error("warning: could not read .env:", (e as Error).message); }
structuredConsole("api");
redactConsole(); // the log exit of central redaction: registered run secrets never reach stdout/stderr
const i = process.argv.indexOf("--port");
await serve(Number(i > 0 ? process.argv[i + 1] : process.env.PORT ?? 8080));
