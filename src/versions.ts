// Saved versions of a dictionary, wherever they are kept (files next to it for the
// CLI, the browser's storage for the web page). Browser-safe: no Node imports.

import { applyDelta, diff, type Delta } from "./delta.ts";

export interface VersionInfo {
  id: string;
  /** ISO time the version was recorded. */
  time: string;
  hash: string;
  size: number;
  /** Set when this version was made by restoring an older one. */
  restoredFrom?: string;
}

/**
 * The version "undo" goes back to: the one before the current version. When the
 * current version came from a restore, it stands for the version it restored, so
 * repeated undos keep going back instead of bouncing between two versions.
 */
export function undoTarget<V extends { id: string; restoredFrom?: string }>(versions: readonly V[]): V | undefined {
  const byId = new Map(versions.map((v) => [v.id, v]));
  let cur = versions[0];
  const seen = new Set<string>();
  while (cur?.restoredFrom && byId.has(cur.restoredFrom) && !seen.has(cur.id)) {
    seen.add(cur.id);
    cur = byId.get(cur.restoredFrom);
  }
  if (!cur) return undefined;
  return versions[versions.indexOf(cur) + 1];
}

// ---- versions kept as differences --------------------------------------------------
//
// A history is a list of versions, newest first. The newest is always kept whole;
// an older one is kept either whole (every CHECKPOINT-th, so reading any version
// never needs more than CHECKPOINT - 1 steps) or as the delta that turns the next
// newer version into it. Dropping the oldest versions never breaks the rest.

export const CHECKPOINT = 50;

export interface ChainVersion {
  id: string;
  time: string;
  restoredFrom?: string;
  /** The version whole, as dictionary JSON text… */
  text?: string;
  /** …or the delta from the next newer version's dictionary to this one's. */
  delta?: Delta;
}

const meta = (v: ChainVersion) => ({ id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}) });

/**
 * The first `count` versions as parsed dictionaries (null where one can't be read),
 * newest first. Versions share the parts they have in common: don't change them.
 */
export function readChain<V extends ChainVersion>(chain: readonly V[], count = chain.length): Array<Omit<V, "text" | "delta"> & { file: unknown }> {
  const out: Array<Omit<V, "text" | "delta"> & { file: unknown }> = [];
  let file: unknown = null;
  for (let i = 0; i < Math.min(count, chain.length); i++) {
    const v = chain[i]!;
    if (v.text !== undefined) {
      try { file = JSON.parse(v.text); } catch { file = null; }
    } else if (v.delta && file !== null) {
      try { file = applyDelta(file, v.delta); } catch { file = null; }
    } else {
      file = null;
    }
    const { text: _t, delta: _d, ...rest } = v;
    out.push({ ...rest, file } as Omit<V, "text" | "delta"> & { file: unknown });
  }
  return out;
}

const asText = (file: unknown) => JSON.stringify(file, null, 2) + "\n";

/** One version's dictionary text, or undefined if it isn't there or can't be read. */
export function versionText(chain: readonly ChainVersion[], id: string): string | undefined {
  const at = chain.findIndex((v) => v.id === id);
  if (at < 0) return undefined;
  if (chain[at]!.text !== undefined) return chain[at]!.text;
  // Start from the nearest whole version newer than it.
  let from = at;
  while (from > 0 && chain[from]!.text === undefined) from--;
  const file = readChain(chain.slice(from), at - from + 1).at(-1)?.file;
  return file === null || file === undefined ? undefined : asText(file);
}

/** True when the newest version should stay whole when a newer one is added. */
export function staysWhole(chain: readonly ChainVersion[]): boolean {
  let deltas = 0;
  for (let i = 1; i < chain.length && chain[i]!.text === undefined; i++) deltas++;
  return deltas >= CHECKPOINT - 1;
}

/**
 * Add `text` as the newest version: the current newest becomes a delta (unless it is
 * due to stay whole, or can't be read), and versions beyond `keep` are dropped.
 * Returns the new chain; `chain` itself is not changed.
 */
export function pushVersion(chain: readonly ChainVersion[], v: { id: string; time: string; restoredFrom?: string; text: string }, keep = 300): ChainVersion[] {
  const out = [...chain];
  const head = out[0];
  if (head?.text !== undefined && !staysWhole(out)) {
    try {
      const d = diff(JSON.parse(v.text), JSON.parse(head.text));
      out[0] = { ...meta(head), delta: d ?? { keys: {} } };
    } catch { /* unreadable: keep it whole */ }
  }
  out.unshift({ ...meta(v), text: v.text });
  return out.slice(0, keep);
}

/**
 * Versions as parsed dictionaries (newest first; null for one that can't be read) as
 * a chain: whole every CHECKPOINT versions and after an unreadable one, deltas between.
 */
export function chainFromFiles(versions: ReadonlyArray<{ id: string; time: string; restoredFrom?: string; file: unknown }>, keep = 300): ChainVersion[] {
  const out: ChainVersion[] = [];
  let newer: unknown = null;
  let sinceWhole = 0;
  for (const v of versions.slice(0, keep)) {
    if (v.file === null || v.file === undefined) { newer = null; continue; } // left out
    const d = newer !== null && sinceWhole < CHECKPOINT - 1 ? diff(newer, v.file) : undefined;
    if (d === undefined) { out.push({ ...meta(v), text: asText(v.file) }); sinceWhole = 0; }
    else { out.push({ ...meta(v), delta: d ?? { keys: {} } }); sinceWhole++; }
    newer = v.file;
  }
  return out;
}

/** Versions given whole (newest first) as a chain. */
export function toChain(versions: ReadonlyArray<{ id: string; time: string; restoredFrom?: string; text: string }>, keep = 300): ChainVersion[] {
  return chainFromFiles(versions.slice(0, keep).map((v) => {
    let file: unknown = null;
    try { file = JSON.parse(v.text); } catch { /* left out */ }
    return { ...meta(v), file };
  }), keep);
}
