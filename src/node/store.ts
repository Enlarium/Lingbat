// Loading and saving dictionary files in Node.

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Lexicon } from "../lexicon.ts";
import { packLanguage, unpackLanguage, type PackagedVersion } from "../package.ts";
import { recordVersion } from "./history.ts";
import { pushVersion } from "../versions.ts";

export function loadDictionary(path: string, opts: { create?: boolean } = {}): Lexicon {
  if (!existsSync(path)) {
    if (opts.create === false) throw new Error(`no such file: ${path}`);
    return new Lexicon();
  }
  return Lexicon.fromJSON(readFileSync(path, "utf8"));
}

/**
 * Write atomically (temp file + rename). Skips the write when nothing changed,
 * unless forced. Returns true if the file was written. Each save is kept as a
 * version in a hidden folder next to the file (see history.ts) unless history is false.
 */
export function saveDictionary(
  lex: Lexicon, path: string,
  opts: { force?: boolean; history?: boolean; restoredFrom?: string } = {},
): boolean {
  if (!lex.dirty && !opts.force && existsSync(path)) return false;
  const text = lex.serialize();
  const history = opts.history ?? true;
  mkdirSync(dirname(path), { recursive: true });
  if (history) recordVersion(path); // the file as it was, in case it changed outside this program
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
  if (history) recordVersion(path, text, { restoredFrom: opts.restoredFrom });
  lex.markSaved();
  return true;
}

/**
 * Load, run, save. Every change is all-or-nothing, so the dictionary is
 * always consistent; it is saved even if fn throws, so earlier work isn't lost.
 */
export async function withDictionary<T>(path: string, fn: (lex: Lexicon) => T | Promise<T>): Promise<T> {
  const lex = loadDictionary(path);
  try {
    return await fn(lex);
  } finally {
    saveDictionary(lex, path);
  }
}

// ---- language ZIPs (as saved by the web page) -------------------------------------

export interface LoadedPackage {
  lex: Lexicon;
  name: string;
  /** Saved versions in the ZIP, newest first (whole or as deltas: see versions.ts). */
  versions: PackagedVersion[];
}

/** Open a language ZIP (a new, empty language if the file doesn't exist). */
export async function loadPackage(path: string): Promise<LoadedPackage> {
  const fallback = basename(path).replace(/\.zip$/i, "");
  if (!existsSync(path)) return { lex: new Lexicon({ format_version: 2, name: fallback, patterns: {}, words: [] }), name: fallback, versions: [] };
  const pkg = await unpackLanguage(new Uint8Array(readFileSync(path)), basename(path));
  return { lex: Lexicon.fromJSON(pkg.text), name: pkg.name, versions: pkg.versions };
}

const sameJson = (a: string, b: string) => {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return a === b;
  }
};

/**
 * Write a language ZIP atomically, adding the current state to its history (newest
 * 300 kept). Skips the write when nothing changed, unless forced.
 */
export async function savePackage(lex: Lexicon, path: string, pkg: { name: string; versions: PackagedVersion[] }, opts: { force?: boolean } = {}): Promise<boolean> {
  if (!lex.dirty && !opts.force && existsSync(path)) return false;
  const text = lex.serialize();
  const name = typeof lex.getProperty("name") === "string" ? (lex.getProperty("name") as string) : pkg.name;
  const newest = pkg.versions[0]?.text;
  if (newest === undefined || !sameJson(newest, text)) {
    const now = new Date();
    pkg.versions = pushVersion(pkg.versions, { id: `${now.toISOString().replace(/[:.]/g, "-")}-cli`, time: now.toISOString(), text });
  }
  const bytes = await packLanguage({ name, text, versions: pkg.versions });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
  lex.markSaved();
  return true;
}
