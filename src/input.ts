// Parsing the short text syntax used by the CLI options and the web form.
// Browser-safe: no Node imports.

import { DictionaryError, type MergeSpec, type OverrideValue } from "./types.ts";

/** ["case=nom|number=sg=>tal", "form=past=>"] -> overrides. VALUE "a,b" = variants, empty = no such form. */
export function parseOverrides(items: readonly string[]): Record<string, OverrideValue> {
  const out: Record<string, OverrideValue> = {};
  for (const item of items) {
    const at = item.indexOf("=>");
    if (at < 0) throw new DictionaryError(`override "${item}" must look like SPEC=>VALUE`);
    const spec = item.slice(0, at).trim();
    const value = item.slice(at + 2).trim();
    out[spec] = value === "" ? null : value.includes(",") ? value.split(",").map((v) => v.trim()).filter(Boolean) : value;
  }
  return out;
}

/** ["clusivity:incl=excl"] -> merges. Empty TO cancels an inherited merge. */
export function parseMerges(items: readonly string[]): MergeSpec | undefined {
  if (!items.length) return undefined;
  const out: MergeSpec = {};
  for (const item of items) {
    const m = /^([^:]+):([^=]+)=(.*)$/.exec(item);
    if (!m) throw new DictionaryError(`merge "${item}" must look like FEATURE:FROM=TO`);
    (out[m[1]!.trim()] ??= {})[m[2]!.trim()] = m[3]!.trim() || null;
  }
  return out;
}

/** ["oblique=tel"] -> named stems. */
export function parseStems(items: readonly string[]): Record<string, string> | undefined {
  if (!items.length) return undefined;
  return Object.fromEntries(items.map((item) => {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new DictionaryError(`stem "${item}" must look like NAME=VALUE`);
    return [item.slice(0, eq).trim(), item.slice(eq + 1).trim()];
  }));
}

/** The reverse of the three parsers above, for showing an existing word in a form. */
export function formatOverrides(o: Record<string, OverrideValue> | undefined): string[] {
  return Object.entries(o ?? {}).map(([k, v]) => `${k}=>${v === null ? "" : Array.isArray(v) ? v.join(",") : v}`);
}

export function formatMerges(m: MergeSpec | undefined): string[] {
  return Object.entries(m ?? {}).flatMap(([f, vals]) => Object.entries(vals).map(([from, to]) => `${f}:${from}=${to ?? ""}`));
}

export function formatStems(s: Record<string, string> | undefined): string[] {
  return Object.entries(s ?? {}).map(([k, v]) => `${k}=${v}`);
}
