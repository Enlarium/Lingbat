// Saved versions of a dictionary file, kept in a hidden folder next to it:
// dict.json -> .dict.json.history/<time>-<hash>.json, plus index.json with notes.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { VersionInfo } from "../versions.ts";

export { undoTarget, type VersionInfo } from "../versions.ts";


const KEEP = 300;
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const ID = /^(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)-([0-9a-f]{12})\.json$/;

export function historyDir(path: string): string {
  return join(dirname(path), `.${basename(path)}.history`);
}

function readIndex(dir: string): Record<string, { restoredFrom?: string }> {
  try {
    return JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
  } catch {
    return {};
  }
}

/** Newest first. */
export function listVersions(path: string): VersionInfo[] {
  const dir = historyDir(path);
  if (!existsSync(dir)) return [];
  const index = readIndex(dir);
  return readdirSync(dir)
    .filter((f) => ID.test(f))
    .sort()
    .reverse()
    .map((f) => {
      const m = ID.exec(f)!;
      const id = f.slice(0, -5);
      const t = m[1]!.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/, "T$1:$2:$3.$4Z");
      return { id, time: t, hash: m[2]!, size: statSync(join(dir, f)).size, ...(index[id]?.restoredFrom ? { restoredFrom: index[id]!.restoredFrom } : {}) };
    });
}

export function readVersion(path: string, id: string): string {
  if (!/^[\w-]+$/.test(id)) throw new Error(`bad version id "${id}"`);
  const file = join(historyDir(path), `${id}.json`);
  if (!existsSync(file)) throw new Error(`no version "${id}"`);
  return readFileSync(file, "utf8");
}

/**
 * Record `text` (default: the file as it is on disk) as the newest version, unless it
 * is the same as the newest already. Older versions beyond the newest 300 are dropped.
 */
export function recordVersion(path: string, text?: string, meta: { restoredFrom?: string } = {}): VersionInfo | null {
  if (text === undefined) {
    if (!existsSync(path)) return null;
    text = readFileSync(path, "utf8");
  }
  const hash = hashOf(text);
  const versions = listVersions(path);
  if (versions[0]?.hash === hash && !meta.restoredFrom) return null;
  const dir = historyDir(path);
  mkdirSync(dir, { recursive: true });
  // Strictly later than the newest version, so ids sort by time even within one millisecond.
  let t = Date.now();
  const newest = versions[0] ? Date.parse(versions[0].time) : -Infinity;
  if (t <= newest) t = newest + 1;
  const id = `${new Date(t).toISOString().replace(/[:.]/g, "-")}-${hash}`;
  const tmp = join(dir, `.${id}.tmp`);
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, join(dir, `${id}.json`));
  const index = readIndex(dir);
  if (meta.restoredFrom) index[id] = { restoredFrom: meta.restoredFrom };
  for (const old of versions.slice(KEEP - 1)) {
    unlinkSync(join(dir, `${old.id}.json`));
    delete index[old.id];
  }
  writeFileSync(join(dir, "index.json"), JSON.stringify(index, null, 2) + "\n", "utf8");
  return listVersions(path)[0]!;
}
