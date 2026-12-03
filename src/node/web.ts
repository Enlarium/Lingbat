#!/usr/bin/env node
// Web interface, for development. Run with: node src/node/web.ts [--port 8080] [--host 127.0.0.1]
//
// The page does all its work in the browser, with the library itself, and keeps
// languages in the browser's own storage; saving downloads a .zip. So this server
// only serves files: the page (web/) and the library (src/*.ts, as JavaScript).
// For a public website, build a static copy with `npm run site` and put the site/
// folder on any static host; no server code is needed.

import { existsSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { EXAMPLES } from "./site.ts";

const HELP = `Usage: lingbat-web [--port N] [--host ADDR]

Serves the web interface. Languages are kept in each visitor's browser; nothing is
stored on the server. For a public website, use \`npm run site\` (a static copy).
  --port N       default 8080
  --host ADDR    default 127.0.0.1 (use 0.0.0.0 to reach it from other machines)`;

const here = fileURLToPath(new URL(".", import.meta.url));
// Works from both src/node/*.ts and dist/node/*.js: the library is one level up, the page two.
const LIB_DIR = resolve(here, "..");
const WEB_DIR = resolve(here, "../../web");
const EXAMPLES_DIR = resolve(here, "../../examples");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

function send(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8"): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

/**
 * /lib/lexicon.js (or .ts) -> the library module as JavaScript: the TypeScript source
 * with its types removed when there is one, else the built file. Only top-level
 * library files, never node/.
 */
function serveLib(res: ServerResponse, name: string): void {
  const base = /^([a-z_]+)\.(?:ts|js)$/i.exec(name)?.[1];
  if (!base) return send(res, 404, "not found");
  const ts = resolve(LIB_DIR, `${base}.ts`);
  const js = resolve(LIB_DIR, `${base}.js`);
  if (existsSync(ts)) return send(res, 200, stripTypeScriptTypes(readFileSync(ts, "utf8"), { mode: "strip" }), TYPES[".js"]);
  if (existsSync(js)) return send(res, 200, readFileSync(js, "utf8"), TYPES[".js"]);
  send(res, 404, "not found");
}

/** /, /app.js, /style.css, … : files of the page itself, nothing else. */
function serveWeb(res: ServerResponse, path: string): boolean {
  const name = path === "/" ? "index.html" : path.slice(1);
  if (!/^[\w-]+\.(html|js|css)$/.test(name)) return false;
  const file = resolve(WEB_DIR, name);
  if (!existsSync(file)) return false;
  send(res, 200, readFileSync(file, "utf8"), TYPES[name.slice(name.lastIndexOf("."))]);
  return true;
}

/** /examples/spanish.json: the example languages offered on the Open page. */
function serveExample(res: ServerResponse, path: string): boolean {
  const name = /^\/examples\/([\w-]+\.json)$/.exec(path)?.[1];
  if (!name || !EXAMPLES.includes(name)) return false;
  send(res, 200, readFileSync(resolve(EXAMPLES_DIR, name), "utf8"), "application/json; charset=utf-8");
  return true;
}

// stripTypeScriptTypes is marked experimental; that warning would only confuse people running the server.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(warning).includes("stripTypeScriptTypes")) return;
  (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

function main(): void {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: "8080" },
      host: { type: "string", default: "127.0.0.1" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (o.help) return console.log(HELP);
  if (positionals.length) {
    console.error("note: languages are no longer opened from files on the server; import them in the page (File › Import).");
  }
  const port = Number(o.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("error: --port must be a port number");
    process.exitCode = 2;
    return;
  }
  const server = createServer((req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed");
      const p = new URL(req.url ?? "/", "http://x").pathname;
      if (p.startsWith("/lib/")) return serveLib(res, p.slice(5));
      if (serveWeb(res, p)) return;
      if (serveExample(res, p)) return;
      send(res, 404, "not found");
    } catch (e) {
      console.error(e);
      send(res, 500, "server error");
    }
  });
  server.on("error", (e) => {
    console.error(`error: ${e.message}`);
    process.exitCode = 1;
  });
  server.listen(port, o.host, () => {
    const addr = server.address();
    const shown = typeof addr === "object" && addr ? addr.port : port;
    const host = o.host === "0.0.0.0" || o.host === "::" ? "localhost" : o.host;
    console.log(`Open http://${host}:${shown}/  (Ctrl+C to stop)`);
  });
}

main();
