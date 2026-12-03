#!/usr/bin/env node
// Build the website as plain static files: node src/node/site.ts [OUT_DIR]   (default: site)
//
//   OUT_DIR/index.html, app.js, …    the page (web/)
//   OUT_DIR/lib/*.js                 the library (src/*.ts with the types removed)
//   OUT_DIR/examples/*.json          example languages offered on the Open page
//
// Put OUT_DIR on any static host (it may live in a subfolder). Languages are kept in
// each visitor's browser and saved by downloading, so no server code is needed.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = ".inflection-site";
/** Example languages published with the site (the others in examples/ are only for tests). */
export const EXAMPLES = ["spanish.json"];

// stripTypeScriptTypes is marked experimental; the warning isn't useful here.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(warning).includes("stripTypeScriptTypes")) return;
  (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

/** Library source as browser JavaScript: types removed, "./x.ts" imports pointed at "./x.js". */
export function toBrowserJs(ts: string): string {
  return stripTypeScriptTypes(ts, { mode: "strip" })
    .replace(/(\bfrom\s*|\bimport\s*\(\s*)(["'])(\.{1,2}\/[^"']+)\.ts\2/g, "$1$2$3.js$2");
}

export function buildSite(out: string): string[] {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const src = resolve(here, "..");
  const web = resolve(here, "../../web");
  if (existsSync(out) && readdirSync(out).length && !existsSync(join(out, MARKER))) {
    throw new Error(`${out} exists and isn't a site built by this script; choose another folder`);
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "lib"), { recursive: true });
  writeFileSync(join(out, MARKER), "Built by src/node/site.ts; safe to delete and rebuild.\n");
  const written: string[] = [];
  for (const f of readdirSync(web)) {
    if (!/\.(html|js|css)$/.test(f)) continue;
    writeFileSync(join(out, f), readFileSync(join(web, f)));
    written.push(f);
  }
  for (const f of readdirSync(src)) {
    if (!f.endsWith(".ts") || f.endsWith(".d.ts")) continue;
    writeFileSync(join(out, "lib", f.replace(/\.ts$/, ".js")), toBrowserJs(readFileSync(join(src, f), "utf8")));
    written.push(`lib/${f.replace(/\.ts$/, ".js")}`);
  }
  mkdirSync(join(out, "examples"));
  for (const f of EXAMPLES) {
    writeFileSync(join(out, "examples", f), readFileSync(resolve(here, "../../examples", f)));
    written.push(`examples/${f}`);
  }
  return written;
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href || process.argv[1]?.endsWith("site.ts") || process.argv[1]?.endsWith("site.js")) {
  const out = resolve(process.argv[2] ?? "site");
  try {
    const files = buildSite(out);
    console.log(`Built ${files.length} files in ${out}. Put that folder on any static web host.`);
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
