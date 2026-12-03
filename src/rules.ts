// Regex rules, and conversion of the Python version's regex dialect.

import { DictionaryError, type RuleObject, type RuleSpec } from "./types.ts";

export type Rule =
  | { kind: "suffix"; text: string }
  | { kind: "regex"; regex: RegExp; replace: string };

function compileRegex(source: string, flags: string, where: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (e) {
    throw new DictionaryError(`${where}: bad regex ${JSON.stringify(source)}: ${(e as Error).message}`);
  }
}

function isRuleObject(r: unknown): r is RuleObject {
  return (
    typeof r === "object" && r !== null &&
    typeof (r as RuleObject).match === "string" &&
    typeof (r as RuleObject).replace === "string"
  );
}

/** A first-match rule list (named forms, derived stems). */
export function compileRuleList(spec: RuleSpec, where: string): Rule[] {
  const list = Array.isArray(spec) ? spec : [spec];
  if (list.length === 0) throw new DictionaryError(`${where}: empty rule list`);
  return list.map((r) => {
    if (typeof r === "string") return { kind: "suffix", text: r };
    if (isRuleObject(r)) {
      return { kind: "regex", regex: compileRegex(r.match, "u", where), replace: r.replace };
    }
    throw new DictionaryError(
      `${where}: a rule must be a suffix string or {"match", "replace"}, got ${JSON.stringify(r)}`,
    );
  });
}

/** Apply the first rule whose regex matches (first occurrence only). null if none match. */
export function applyFirst(rules: readonly Rule[], s: string): string | null {
  for (const r of rules) {
    if (r.kind === "suffix") return s + r.text;
    if (r.regex.test(s)) return s.replace(r.regex, r.replace);
  }
  return null;
}

/** Phonology: every rule, in order, replacing every match. */
export function compilePhonology(list: unknown, where: string): Rule[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new DictionaryError(`${where}: must be a list of {"match", "replace"}`);
  return list.map((r, i) => {
    if (!isRuleObject(r)) throw new DictionaryError(`${where}[${i}]: must be {"match", "replace"}`);
    return { kind: "regex", regex: compileRegex(r.match, "gu", `${where}[${i}]`), replace: r.replace };
  });
}

export function applyAll(rules: readonly Rule[], s: string): string {
  for (const r of rules) {
    if (r.kind === "regex") s = s.replace(r.regex, r.replace);
    else s += r.text;
  }
  return s;
}

// ---- migration from format 1 (Python `re` dialect) -------------------------

/** \Z -> $, \A -> ^, (?P<n> -> (?<n>, (?P=n) -> \k<n> */
export function pythonRegexToJs(src: string): string {
  let out = "";
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      const n = src[i + 1];
      i++;
      if (n === undefined) { out += "\\"; break; }
      if (!inClass && n === "Z") out += "$";
      else if (!inClass && n === "A") out += "^";
      else out += "\\" + n;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    if (!inClass && src.startsWith("(?P<", i)) { out += "(?<"; i += 3; continue; }
    if (!inClass && src.startsWith("(?P=", i)) {
      const end = src.indexOf(")", i);
      out += `\\k<${src.slice(i + 4, end)}>`;
      i = end;
      continue;
    }
    out += c;
  }
  return out;
}

/** \1 -> $1, \g<name> -> $<name>, literal $ -> $$ */
export function pythonReplacementToJs(src: string): string {
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "$") { out += "$$"; continue; }
    if (c !== "\\") { out += c; continue; }
    const n = src[i + 1];
    if (n === undefined) { out += "\\"; break; }
    if (/\d/.test(n)) {
      const digits = /^\d{1,2}/.exec(src.slice(i + 1))![0];
      out += "$" + digits;
      i += digits.length;
    } else if (n === "g" && src[i + 2] === "<") {
      const end = src.indexOf(">", i);
      const name = src.slice(i + 3, end);
      out += /^\d+$/.test(name) ? "$" + name : `$<${name}>`;
      i = end;
    } else if (n === "n") { out += "\n"; i++; }
    else if (n === "t") { out += "\t"; i++; }
    else { out += n; i++; }
  }
  return out;
}

function migrateRuleSpec(spec: unknown): unknown {
  if (Array.isArray(spec)) return spec.map(migrateRuleSpec);
  if (isRuleObject(spec)) {
    return { ...spec, match: pythonRegexToJs(spec.match), replace: pythonReplacementToJs(spec.replace) };
  }
  return spec;
}

/** Rewrite one format-1 pattern definition into JavaScript regex syntax. */
export function migratePatternV1(def: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...def };
  for (const key of ["forms", "stems"]) {
    const table = def[key];
    if (table && typeof table === "object") {
      out[key] = Object.fromEntries(
        Object.entries(table as Record<string, unknown>).map(([k, v]) => [k, migrateRuleSpec(v)]),
      );
    }
  }
  if (Array.isArray(def.phonology)) out.phonology = migrateRuleSpec(def.phonology);
  return out;
}
