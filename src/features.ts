// Grammatical features, cells (one combination of feature values), specs
// (partial descriptions of cells) and merges.

import { DictionaryError, type FeatureDef, type MergeSpec, type SpecInput } from "./types.ts";

export type Values = Record<string, string>;
/** feature -> allowed values. A cell matches when every listed feature has an allowed value. */
export type Spec = Map<string, Set<string>>;

export interface Cell {
  readonly key: string;
  readonly values: Readonly<Values>;
}

export interface Feature {
  readonly name: string;
  readonly values: readonly string[];
  readonly appliesWhen: Spec;
}

const RESERVED = /[=|,.*\s]/;

export function parseSpec(input: SpecInput | undefined, where: string): Spec {
  const spec: Spec = new Map();
  const add = (f: string, vals: string[]) => {
    f = f.trim();
    if (!f) throw new DictionaryError(`${where}: empty feature name`);
    if (spec.has(f)) throw new DictionaryError(`${where}: feature "${f}" listed twice`);
    const clean = vals.map((v) => String(v).trim()).filter(Boolean);
    if (!clean.length) throw new DictionaryError(`${where}: no values given for "${f}"`);
    spec.set(f, new Set(clean));
  };
  if (input === undefined || input === "") return spec;
  if (typeof input === "string") {
    for (const part of input.split("|")) {
      const eq = part.indexOf("=");
      if (eq <= 0) throw new DictionaryError(`${where}: "${part}" should look like feature=value`);
      add(part.slice(0, eq), part.slice(eq + 1).split(","));
    }
  } else if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    for (const [f, v] of Object.entries(input)) add(f, Array.isArray(v) ? v : [v]);
  } else {
    throw new DictionaryError(`${where}: expected "feature=value|..." or an object`);
  }
  return spec;
}

export function specMatches(spec: Spec, values: Readonly<Values>): boolean {
  for (const [f, allowed] of spec) {
    const v = values[f];
    if (v === undefined || !allowed.has(v)) return false;
  }
  return true;
}

export function specToString(spec: Spec): string {
  return [...spec].map(([f, vs]) => `${f}=${[...vs].join(",")}`).join("|");
}

export function cellKey(order: readonly string[], values: Readonly<Values>): string {
  const parts: string[] = [];
  for (const f of order) if (values[f] !== undefined) parts.push(`${f}=${values[f]}`);
  return parts.join("|");
}

export class FeatureSpace {
  readonly features = new Map<string, Feature>();

  constructor(defs: Record<string, FeatureDef> = {}) {
    if (typeof defs !== "object" || defs === null) throw new DictionaryError("'features' must be an object");
    for (const [name, def] of Object.entries(defs)) {
      const where = `feature "${name}"`;
      if (!name || RESERVED.test(name)) throw new DictionaryError(`${where}: name may not contain = | , . * or spaces`);
      if (!def || !Array.isArray(def.values) || def.values.length === 0) {
        throw new DictionaryError(`${where}: 'values' must be a non-empty list`);
      }
      const seen = new Set<string>();
      for (const v of def.values) {
        if (typeof v !== "string" || !v || RESERVED.test(v)) {
          throw new DictionaryError(`${where}: value ${JSON.stringify(v)} must be a non-empty string without = | , . * or spaces`);
        }
        if (seen.has(v)) throw new DictionaryError(`${where}: value "${v}" listed twice`);
        seen.add(v);
      }
      this.features.set(name, {
        name,
        values: [...def.values],
        appliesWhen: parseSpec(def.applies_when, `${where} applies_when`),
      });
    }
    for (const f of this.features.values()) this.checkSpec(f.appliesWhen, `feature "${f.name}" applies_when`);
  }

  get(name: string): Feature {
    const f = this.features.get(name);
    if (!f) throw new DictionaryError(`unknown feature "${name}"`);
    return f;
  }

  /** Every feature and value in the spec exists (and, if order is given, belongs to it). */
  checkSpec(spec: Spec, where: string, order?: readonly string[]): void {
    for (const [f, vals] of spec) {
      const feat = this.features.get(f);
      if (!feat) throw new DictionaryError(`${where}: unknown feature "${f}"`);
      if (order && !order.includes(f)) throw new DictionaryError(`${where}: feature "${f}" is not in this paradigm`);
      for (const v of vals) {
        if (!feat.values.includes(v)) {
          throw new DictionaryError(`${where}: "${v}" is not a value of "${f}" (${feat.values.join(", ")})`);
        }
      }
    }
  }

  /** Validate a paradigm: known features, no repeats, dependencies come first. */
  checkOrder(order: readonly string[], where: string): void {
    if (!Array.isArray(order) || order.length === 0) throw new DictionaryError(`${where}: must be a non-empty list of features`);
    order.forEach((name, i) => {
      if (order.indexOf(name) !== i) throw new DictionaryError(`${where}: "${name}" listed twice`);
      const feat = this.features.get(name);
      if (!feat) throw new DictionaryError(`${where}: unknown feature "${name}"`);
      for (const dep of feat.appliesWhen.keys()) {
        if (!order.slice(0, i).includes(dep)) {
          throw new DictionaryError(`${where}: "${name}" depends on "${dep}", which must come earlier`);
        }
      }
    });
  }

  /** All cells of a paradigm, skipping features whose applies_when fails. */
  enumerate(order: readonly string[]): Cell[] {
    const out: Cell[] = [];
    const values: Values = {};
    const rec = (i: number) => {
      if (i === order.length) {
        const v = { ...values };
        out.push({ key: cellKey(order, v), values: v });
        return;
      }
      const f = this.get(order[i]!);
      if (!specMatches(f.appliesWhen, values)) { rec(i + 1); return; }
      for (const v of f.values) {
        values[f.name] = v;
        rec(i + 1);
        delete values[f.name];
      }
    };
    rec(0);
    return out;
  }

  /** Drop features that no longer apply; fail if one now applies but has no value. */
  normalise(order: readonly string[], values: Readonly<Values>): Values {
    const out: Values = {};
    for (const name of order) {
      if (!specMatches(this.get(name).appliesWhen, out)) continue;
      const v = values[name];
      if (v === undefined) throw new DictionaryError(`a merge leaves feature "${name}" without a value`);
      out[name] = v;
    }
    return out;
  }
}

// ---- labels for people -----------------------------------------------------

/** A feature or value name as shown: names can't hold spaces, so "_" stands for one. */
export const labelName = (name: string): string => name.replace(/(?<=[^_])_(?=[^_])/g, " ");

/**
 * A cell key or spec as shown: "number=sg|case=gen,dat" -> "number sg, case gen or dat".
 * A whole-form class's cell ("form=past", or a bare "past") is just the form's name.
 */
export function labelSpec(spec: string): string {
  const whole = /^(?:form=)?([^=|]*)$/.exec(spec);
  if (whole) return labelName(whole[1]!);
  return spec.split("|").map((part) => {
    const eq = part.indexOf("=");
    return `${labelName(part.slice(0, eq))} ${part.slice(eq + 1).split(",").map(labelName).join(" or ")}`;
  }).join(", ");
}

// ---- kinds of form ----------------------------------------------------------

export interface CellGroup<C> {
  /** The feature that decides the kind, and its values in this group; null: one group of every cell. */
  by: { feature: string; values: string[] } | null;
  cells: C[];
}

/**
 * Split a paradigm's cells into kinds of form, for showing as separate tables: when
 * the values of one feature decide which other features apply (a verb's mood deciding
 * whether there is a person), values with the same features share a group. That feature
 * is the first one, always applying itself, that another's applies_when names. Groups
 * and their cells stay in paradigm order.
 */
export function groupCells<C extends { values: Readonly<Values> }>(
  space: FeatureSpace, order: readonly string[], cells: readonly C[],
): CellGroup<C>[] {
  const dependsOn = (f: string, on: string) => space.get(f).appliesWhen.has(on);
  const feature = order.find((f) => !space.get(f).appliesWhen.size && order.some((g) => dependsOn(g, f)));
  if (feature !== undefined) {
    const dependents = order.filter((g) => dependsOn(g, feature));
    const groups = new Map<string, CellGroup<C>>();
    for (const value of space.get(feature).values) {
      const mine = cells.filter((c) => c.values[feature] === value);
      if (!mine.length) continue;
      const kind = dependents.filter((g) => mine.some((c) => c.values[g] !== undefined)).join("|");
      const group = groups.get(kind) ?? { by: { feature, values: [] }, cells: [] };
      group.by!.values.push(value);
      group.cells.push(...mine);
      groups.set(kind, group);
    }
    if (groups.size > 1) return [...groups.values()];
  }
  return [{ by: null, cells: [...cells] }];
}

// ---- merges ----------------------------------------------------------------

export type MergeLevel = "language" | "pattern" | "word";
/** One way a value merges: into `to`, in cells matching `when` (null: everywhere). */
export interface MergeOption {
  readonly to: string;
  readonly when: Spec | null;
}
export interface MergeRule {
  /** Tried in order; the first whose `when` matches the cell applies. */
  readonly options: readonly MergeOption[];
  readonly level: MergeLevel;
  readonly source: string;
}
export type MergeTable = ReadonlyMap<string, ReadonlyMap<string, MergeRule>>;

export const EMPTY_MERGES: MergeTable = new Map();

/** Describe a merge option: "du → pl" or "du → pl when case=gen". */
export function describeMerge(from: string, o: MergeOption): string {
  return `${from} → ${o.to}${o.when ? ` when ${specToString(o.when)}` : ""}`;
}

/** Layer a merge spec over an existing table; null removes an inherited merge. */
export function layerMerges(
  base: MergeTable,
  spec: MergeSpec | undefined,
  level: MergeLevel,
  source: string,
  space: FeatureSpace,
  where: string,
): MergeTable {
  if (spec === undefined) return base;
  if (typeof spec !== "object" || spec === null) throw new DictionaryError(`${where}: 'merge' must be an object`);
  const out = new Map<string, Map<string, MergeRule>>();
  for (const [f, m] of base) out.set(f, new Map(m));
  for (const [f, mapping] of Object.entries(spec)) {
    const feat = space.features.get(f);
    if (!feat) throw new DictionaryError(`${where}: merge names unknown feature "${f}"`);
    if (typeof mapping !== "object" || mapping === null) throw new DictionaryError(`${where}: merge.${f} must be an object`);
    const m = out.get(f) ?? new Map<string, MergeRule>();
    out.set(f, m);
    for (const [from, target] of Object.entries(mapping)) {
      const at = `${where}: merge.${f}.${from}`;
      if (!feat.values.includes(from)) throw new DictionaryError(`${where}: merge.${f}: unknown value "${from}"`);
      if (target === null) { m.delete(from); continue; }
      const list = Array.isArray(target) ? target : [target];
      if (!list.length) throw new DictionaryError(`${at}: empty list`);
      const options = list.map((t): MergeOption => {
        const to = typeof t === "string" ? t : t && typeof t === "object" ? t.to : undefined;
        if (typeof to !== "string" || !feat.values.includes(to)) throw new DictionaryError(`${at}: unknown value ${JSON.stringify(to)}`);
        if (to === from) throw new DictionaryError(`${at} merges a value into itself`);
        let when: Spec | null = null;
        if (typeof t === "object" && t.when !== undefined) {
          when = parseSpec(t.when, `${at} when`);
          space.checkSpec(when, `${at} when`);
          if (when.has(f)) throw new DictionaryError(`${at}: the condition can't name "${f}" itself`);
          if (!when.size) when = null;
        }
        return { to, when };
      });
      m.set(from, { options, level, source });
    }
  }
  for (const [f, m] of out) {
    // A cycle through any combination of options could make a cell merge into itself.
    const next = (v: string) => (m.get(v)?.options ?? []).map((o) => o.to);
    for (const start of m.keys()) {
      const stack = [[start, new Set([start])] as const];
      while (stack.length) {
        const [v, seen] = stack.pop()!;
        for (const to of next(v)) {
          if (seen.has(to)) throw new DictionaryError(`${where}: merges on "${f}" form a cycle through "${to}"`);
          stack.push([to, new Set([...seen, to])]);
        }
      }
    }
  }
  return out;
}

/** Follow merges until the cell stops changing. */
export function resolveCell(
  space: FeatureSpace,
  order: readonly string[],
  values: Readonly<Values>,
  merges: MergeTable,
): Values {
  let cur: Values = { ...values };
  for (let i = 0; i < 32; i++) {
    const next: Values = { ...cur };
    let changed = false;
    for (const f of order) {
      const v = next[f];
      if (v === undefined) continue;
      const option = merges.get(f)?.get(v)?.options.find((o) => !o.when || specMatches(o.when, cur));
      if (option) { next[f] = option.to; changed = true; }
    }
    if (!changed) return cur;
    cur = space.normalise(order, next);
  }
  throw new DictionaryError("merges never settle (they cycle across features)");
}
