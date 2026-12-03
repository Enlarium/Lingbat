// Editing the grammar of a dictionary: parts of speech (paradigms), features and
// their values. Each function takes a dictionary file (JSON) and returns a changed
// copy, carrying the change through to everything that names the feature or value:
// slot ending keys, merges, non-standard-form specs, stem selection and
// applies_when conditions. Nothing here validates the result: load it with
// `new Lexicon(file)` or apply it with `Lexicon.replaceGrammar(file)`, which do.
// Browser-safe: no Node imports.

import {
  DictionaryError, type DictionaryFile, type MergeCondition, type MergeSpec, type MergeTarget, type SlotDef, type SpecInput,
} from "./types.ts";

type File = DictionaryFile;
const clone = <T>(x: T): T => structuredClone(x);
const RESERVED = /[=|,.*\s]/;

function checkName(kind: string, name: string): void {
  if (typeof name !== "string" || !name || RESERVED.test(name)) {
    throw new DictionaryError(`${kind} ${JSON.stringify(name)} must be non-empty, without = | , . * or spaces`);
  }
}

const featureDef = (file: File, f: string) => {
  const def = file.features?.[f];
  if (!def) throw new DictionaryError(`unknown feature "${f}"`);
  return def;
};

/** Rename a key of an object, keeping its position. */
function renameKey<T>(obj: Record<string, T>, from: string, to: string): Record<string, T> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k === from ? to : k, v]));
}

// ---- specs ("case=gen,dat|number=pl") ---------------------------------------------

type SpecList = Array<[string, string[]]>;

function specList(spec: SpecInput): SpecList {
  if (typeof spec === "string") {
    return spec.split("|").map((p) => p.trim()).filter(Boolean).map((p) => {
      const eq = p.indexOf("=");
      return [p.slice(0, eq).trim(), p.slice(eq + 1).split(",").map((v) => v.trim()).filter(Boolean)];
    });
  }
  return Object.entries(spec).map(([f, v]) => [f, Array.isArray(v) ? [...v] : [v]]);
}

/**
 * Rewrite a spec, keeping its style (string or object). `fn` returns the new
 * [feature, values] for an entry, or null to drop it. Returns "void" when an entry
 * ends up with no values: the spec can no longer match anything.
 */
function rewriteSpec(spec: SpecInput, fn: (f: string, vals: string[]) => [string, string[]] | null): SpecInput | "void" {
  if (typeof spec === "string" && !spec.includes("=")) return spec; // a bare form name
  const out: SpecList = [];
  for (const [f, vals] of specList(spec)) {
    const r = fn(f, vals);
    if (r === null) continue;
    if (!r[1].length) return "void";
    out.push(r);
  }
  return typeof spec === "string"
    ? out.map(([f, vs]) => `${f}=${vs.join(",")}`).join("|")
    : Object.fromEntries(out.map(([f, vs]) => [f, vs.length === 1 ? vs[0]! : vs]));
}

// ---- slots -----------------------------------------------------------------------

const slotName = (s: SlotDef) => s.name ?? s.features.join("+");

/** The slot a pattern (or the pattern it extends) defines under this name. */
function findSlot(file: File, pattern: string, name: string, seen = new Set<string>()): SlotDef | undefined {
  const def = file.patterns[pattern];
  if (!def || seen.has(pattern)) return undefined;
  seen.add(pattern);
  return def.slots?.find((s) => slotName(s) === name) ?? (def.extends ? findSlot(file, def.extends, name, seen) : undefined);
}

/** Part of speech of a pattern, following `extends`. */
function patternPos(file: File, name: string, seen = new Set<string>()): string | undefined {
  const def = file.patterns[name];
  if (!def || seen.has(name)) return undefined;
  seen.add(name);
  return def.pos ?? (def.extends ? patternPos(file, def.extends, seen) : undefined);
}

/**
 * Split an ending key ("1.du.incl") into feature -> value. Features that don't
 * apply in a cell are absent from its key, so each part goes to the next feature
 * that has it as a value. Returns null for "*" or a key that doesn't parse.
 */
function parseKey(key: string, features: string[], valuesOf: (f: string) => readonly string[]): Map<string, string> | null {
  if (key === "*") return null;
  const out = new Map<string, string>();
  let fi = 0;
  for (const part of key.split(".")) {
    while (fi < features.length && !valuesOf(features[fi]!).includes(part)) fi++;
    if (fi === features.length) return null;
    out.set(features[fi]!, part);
    fi++;
  }
  return out;
}

const joinKey = (parts: Map<string, string>, features: string[]) =>
  features.filter((f) => parts.has(f)).map((f) => parts.get(f)).join(".");

/**
 * Rewrite every ending key (in slots and affix_overrides) that names `feature`.
 * `fn` gets the value and returns the new value(s): one key becomes as many keys as
 * values returned (none deletes it).
 */
function rewriteKeys(file: File, before: File, feature: string, fn: (value: string) => string[]): void {
  const valuesOf = (f: string) => before.features?.[f]?.values ?? [];
  const rewriteTable = <T>(table: Record<string, T>, features: string[]): Record<string, T> => {
    if (!features.includes(feature)) return table;
    const out: Record<string, T> = {};
    for (const [key, v] of Object.entries(table)) {
      const parts = parseKey(key, features, valuesOf);
      const val = parts?.get(feature);
      if (!parts || val === undefined) { out[key] = v; continue; }
      for (const nv of fn(val)) {
        const k = joinKey(new Map(parts).set(feature, nv), features);
        if (!(k in out)) out[k] = clone(v);
      }
    }
    return out;
  };
  for (const [name, def] of Object.entries(file.patterns)) {
    for (const slot of def.slots ?? []) slot.affix = rewriteTable(slot.affix, slot.features);
    for (const [sname, table] of Object.entries(def.affix_overrides ?? {})) {
      const slot = findSlot(before, name, sname);
      if (slot) def.affix_overrides![sname] = rewriteTable(table, slot.features);
    }
  }
}

// ---- merges and specs everywhere ---------------------------------------------------

/** The merge conditions of a target as a list (a plain value is a condition with no `when`). */
function targetList(t: MergeTarget): MergeCondition[] {
  if (t === null) return [];
  if (typeof t === "string") return [{ to: t }];
  return Array.isArray(t) ? t : [t];
}

/** A list back to the shortest form: a plain value when there is one unconditional target. */
function packTarget(list: MergeCondition[]): MergeTarget | undefined {
  if (!list.length) return undefined;
  if (list.length === 1) return list[0]!.when === undefined ? list[0]!.to : list[0]!;
  return list;
}

/** Run fn on every merge spec (language, patterns, words), then drop any left empty. */
function eachMerge(file: File, fn: (m: MergeSpec) => void): void {
  const tidy = (owner: { merge?: MergeSpec }) => {
    if (!owner.merge) return;
    fn(owner.merge);
    for (const [f, m] of Object.entries(owner.merge)) if (!Object.keys(m).length) delete owner.merge[f];
    if (!Object.keys(owner.merge).length) delete owner.merge;
  };
  tidy(file);
  Object.values(file.patterns).forEach(tidy);
  file.words.forEach(tidy);
}

/** Apply a spec rewrite to applies_when, stem_selection and word overrides. "void" specs are dropped. */
function rewriteSpecs(file: File, fn: (f: string, vals: string[]) => [string, string[]] | null): void {
  for (const [name, def] of Object.entries(file.features ?? {})) {
    if (def.applies_when === undefined) continue;
    const r = rewriteSpec(def.applies_when, fn);
    if (r === "void") throw new DictionaryError(`feature "${name}" would never apply (its applies_when names only removed values)`);
    if (r === "" || (typeof r === "object" && !Object.keys(r).length)) delete def.applies_when;
    else def.applies_when = r;
  }
  for (const p of Object.values(file.patterns)) {
    if (!p.stem_selection) continue;
    p.stem_selection = p.stem_selection.flatMap((s) => {
      const r = rewriteSpec(s.when, fn);
      return r === "void" ? [] : [{ ...s, when: r }];
    });
  }
  // Conditions inside merges; a condition that can no longer match drops its merge.
  eachMerge(file, (m) => {
    for (const [f, table] of Object.entries(m)) {
      for (const [from, target] of Object.entries(table)) {
        if (target === null) continue;
        const list = targetList(target).flatMap((c) => {
          if (c.when === undefined) return [c];
          const r = rewriteSpec(c.when, fn);
          return r === "void" ? [] : r === "" || (typeof r === "object" && !Object.keys(r).length) ? [{ to: c.to }] : [{ ...c, when: r }];
        });
        const packed = packTarget(list);
        if (packed === undefined) delete table[from];
        else table[from] = packed;
      }
      void f;
    }
  });
  for (const w of file.words) {
    if (!w.overrides) continue;
    const out: typeof w.overrides = {};
    for (const [k, v] of Object.entries(w.overrides)) {
      const r = rewriteSpec(k, fn);
      if (r !== "void" && r !== "") out[r as string] = v;
    }
    w.overrides = out;
    if (!Object.keys(out).length) delete w.overrides;
  }
}

/** Run fn on every intrinsic-values object (classes and lexemes), then drop empty ones. */
function eachIntrinsic(file: File, fn: (values: Record<string, string>) => void): void {
  for (const holder of [...Object.values(file.patterns), ...file.words]) {
    if (!holder.intrinsic) continue;
    fn(holder.intrinsic);
    if (!Object.keys(holder.intrinsic).length) delete holder.intrinsic;
  }
}

// ---- values ---------------------------------------------------------------------

/**
 * Add a value to a feature. Every ending for `copyFrom` is copied to the new value,
 * so classes stay complete; edit the endings afterwards.
 */
export function addValue(file: File, feature: string, value: string, copyFrom?: string): File {
  checkName("value", value);
  const out = clone(file);
  const def = featureDef(out, feature);
  if (def.values.includes(value)) throw new DictionaryError(`"${feature}" already has the value "${value}"`);
  const source = copyFrom ?? def.values[0]!;
  if (!def.values.includes(source)) throw new DictionaryError(`"${feature}" has no value "${source}"`);
  def.values.push(value);
  rewriteKeys(out, file, feature, (v) => (v === source ? [v, value] : [v]));
  return out;
}

export function renameValue(file: File, feature: string, from: string, to: string): File {
  checkName("value", to);
  const out = clone(file);
  const def = featureDef(out, feature);
  const i = def.values.indexOf(from);
  if (i < 0) throw new DictionaryError(`"${feature}" has no value "${from}"`);
  if (from === to) return out;
  if (def.values.includes(to)) throw new DictionaryError(`"${feature}" already has the value "${to}"`);
  def.values[i] = to;
  rewriteKeys(out, file, feature, (v) => [v === from ? to : v]);
  eachMerge(out, (m) => {
    if (!m[feature]) return;
    m[feature] = Object.fromEntries(Object.entries(m[feature]).map(([k, v]) => [
      k === from ? to : k,
      v === null ? null : packTarget(targetList(v).map((c) => ({ ...c, to: c.to === from ? to : c.to }))) ?? null,
    ]));
  });
  rewriteSpecs(out, (f, vals) => [f, f === feature ? vals.map((v) => (v === from ? to : v)) : vals]);
  eachIntrinsic(out, (values) => { if (values[feature] === from) values[feature] = to; });
  return out;
}

/** Remove a value: its endings, merges and non-standard forms go with it. */
export function removeValue(file: File, feature: string, value: string): File {
  const out = clone(file);
  const def = featureDef(out, feature);
  if (!def.values.includes(value)) throw new DictionaryError(`"${feature}" has no value "${value}"`);
  if (def.values.length === 1) throw new DictionaryError(`"${value}" is the only value of "${feature}"`);
  def.values = def.values.filter((v) => v !== value);
  rewriteKeys(out, file, feature, (v) => (v === value ? [] : [v]));
  eachMerge(out, (m) => {
    if (!m[feature]) return;
    m[feature] = Object.fromEntries(Object.entries(m[feature]).flatMap(([k, v]) => {
      if (k === value) return [];
      if (v === null) return [[k, null]];
      const packed = packTarget(targetList(v).filter((c) => c.to !== value));
      return packed === undefined ? [] : [[k, packed]];
    }));
    if (!Object.keys(m[feature]).length) delete m[feature];
  });
  rewriteSpecs(out, (f, vals) => [f, f === feature ? vals.filter((v) => v !== value) : vals]);
  eachIntrinsic(out, (values) => { if (values[feature] === value) delete values[feature]; });
  return out;
}

// ---- features ---------------------------------------------------------------------

export function addFeature(file: File, name: string, values: string[]): File {
  checkName("feature", name);
  const out = clone(file);
  out.features ??= {};
  if (out.features[name]) throw new DictionaryError(`feature "${name}" already exists`);
  if (!values.length) throw new DictionaryError(`feature "${name}" needs at least one value`);
  values.forEach((v) => checkName("value", v));
  out.features[name] = { values: [...values] };
  return out;
}

/** Only possible when no part of speech uses the feature. */
export function removeFeature(file: File, name: string): File {
  const out = clone(file);
  featureDef(out, name);
  const users = Object.entries(out.paradigms ?? {}).filter(([p, order]) => order.includes(name) || (out.intrinsic?.[p] ?? []).includes(name)).map(([p]) => p);
  if (users.length) throw new DictionaryError(`feature "${name}" is used by ${users.join(", ")}`);
  delete out.features![name];
  return out;
}

export function renameFeature(file: File, from: string, to: string): File {
  checkName("feature", to);
  const out = clone(file);
  featureDef(out, from);
  if (from === to) return out;
  if (out.features![to]) throw new DictionaryError(`feature "${to}" already exists`);
  out.features = renameKey(out.features!, from, to);
  for (const [pos, order] of Object.entries(out.paradigms ?? {})) out.paradigms![pos] = order.map((f) => (f === from ? to : f));
  // An unnamed slot is named after its features, so renaming a feature renames it; overrides
  // that refer to it (in this class or one based on it) must follow. Named slots keep their name.
  for (const [name, def] of Object.entries(out.patterns)) {
    if (!def.affix_overrides) continue;
    for (const key of Object.keys(def.affix_overrides)) {
      const slot = findSlot(file, name, key);
      if (slot && slot.name === undefined && slot.features.includes(from)) {
        def.affix_overrides = renameKey(def.affix_overrides, key, slot.features.map((f) => (f === from ? to : f)).join("+"));
      }
    }
  }
  for (const def of Object.values(out.patterns)) {
    for (const slot of def.slots ?? []) {
      if (slot.features.includes(from)) slot.features = slot.features.map((f) => (f === from ? to : f));
    }
  }
  eachMerge(out, (m) => {
    if (!m[from]) return;
    m[to] = m[from];
    delete m[from];
  });
  rewriteSpecs(out, (f, vals) => [f === from ? to : f, vals]);
  for (const [pos, list] of Object.entries(out.intrinsic ?? {})) out.intrinsic![pos] = list.map((f) => (f === from ? to : f));
  for (const p of Object.values(out.patterns)) if (p.uninflected) p.uninflected = p.uninflected.map((f) => (f === from ? to : f));
  eachIntrinsic(out, (values) => {
    if (!(from in values)) return;
    const renamed = renameKey(values, from, to);
    for (const k of Object.keys(values)) delete values[k];
    Object.assign(values, renamed);
  });
  return out;
}

export function setAppliesWhen(file: File, feature: string, spec: SpecInput | undefined): File {
  const out = clone(file);
  const def = featureDef(out, feature);
  if (spec === undefined || spec === "") delete def.applies_when;
  else def.applies_when = spec;
  return out;
}

// ---- parts of speech ---------------------------------------------------------------

const posPatterns = (file: File, pos: string) => Object.keys(file.patterns).filter((n) => patternPos(file, n) === pos);

export function addPartOfSpeech(file: File, pos: string, features: string[] = []): File {
  checkName("part of speech", pos);
  const out = clone(file);
  out.paradigms ??= {};
  if (out.paradigms[pos]) throw new DictionaryError(`part of speech "${pos}" already exists`);
  features.forEach((f) => featureDef(out, f));
  out.paradigms[pos] = [...features];
  return out;
}

export function renamePartOfSpeech(file: File, from: string, to: string): File {
  checkName("part of speech", to);
  const out = clone(file);
  if (!out.paradigms?.[from]) throw new DictionaryError(`no part of speech "${from}"`);
  if (from === to) return out;
  if (out.paradigms[to]) throw new DictionaryError(`part of speech "${to}" already exists`);
  out.paradigms = renameKey(out.paradigms, from, to);
  if (out.intrinsic?.[from]) out.intrinsic = renameKey(out.intrinsic, from, to);
  for (const p of Object.values(out.patterns)) if (p.pos === from) p.pos = to;
  for (const w of out.words) if (w.pos === from) w.pos = to;
  return out;
}

/** Only possible when no class or word uses the part of speech. */
export function removePartOfSpeech(file: File, pos: string): File {
  const out = clone(file);
  if (!out.paradigms?.[pos]) throw new DictionaryError(`no part of speech "${pos}"`);
  const classes = posPatterns(out, pos);
  const words = out.words.filter((w) => w.pos === pos).length;
  if (classes.length) throw new DictionaryError(`"${pos}" is used by the classes ${classes.join(", ")}`);
  if (words) throw new DictionaryError(`"${pos}" is used by ${words} lexeme${words === 1 ? "" : "s"}`);
  delete out.paradigms[pos];
  if (out.intrinsic) delete out.intrinsic[pos];
  return out;
}

/**
 * Add a feature to a part of speech's paradigm (at `index`, default the end).
 * Each base class of that part of speech gets a new slot for it with empty endings,
 * ready to fill in.
 */
export function addParadigmFeature(file: File, pos: string, feature: string, index?: number): File {
  const out = clone(file);
  const order = out.paradigms?.[pos];
  if (!order) throw new DictionaryError(`no part of speech "${pos}"`);
  const def = featureDef(out, feature);
  if (order.includes(feature)) throw new DictionaryError(`"${pos}" already has "${feature}"`);
  order.splice(index ?? order.length, 0, feature);
  for (const name of posPatterns(out, pos)) {
    const p = out.patterns[name]!;
    if (!p.slots) continue;
    let sname = feature;
    for (let n = 2; p.slots.some((s) => slotName(s) === sname); n++) sname = `${feature}${n}`;
    p.slots.push({ ...(sname !== feature ? { name: sname } : {}), features: [feature], affix: Object.fromEntries(def.values.map((v) => [v, ""])) });
  }
  return out;
}

/**
 * Remove a feature from a paradigm. Slots for just that feature are removed from
 * the part of speech's classes; a slot that combines it with other features must be
 * changed by hand first. Merges, non-standard forms and stem selection that name it
 * are dropped for that part of speech.
 */
export function removeParadigmFeature(file: File, pos: string, feature: string): File {
  const out = clone(file);
  const order = out.paradigms?.[pos];
  if (!order?.includes(feature)) throw new DictionaryError(`"${pos}" has no feature "${feature}"`);
  out.paradigms![pos] = order.filter((f) => f !== feature);
  const classes = new Set(posPatterns(out, pos));
  const removedSlots = new Set<string>();
  for (const name of classes) {
    const p = out.patterns[name]!;
    if (p.slots) {
      for (const s of p.slots) {
        if (s.features.includes(feature) && s.features.length > 1) {
          throw new DictionaryError(`class "${name}": slot "${slotName(s)}" combines ${s.features.join(" + ")}; change it in the class editor first`);
        }
      }
      p.slots.filter((s) => s.features.includes(feature)).forEach((s) => removedSlots.add(slotName(s)));
      p.slots = p.slots.filter((s) => !s.features.includes(feature));
    }
    if (p.merge?.[feature]) delete p.merge[feature];
    if (p.uninflected) {
      p.uninflected = p.uninflected.filter((f) => f !== feature);
      if (!p.uninflected.length) delete p.uninflected;
    }
    if (p.affix_overrides) for (const s of removedSlots) delete p.affix_overrides[s];
    if (p.stem_selection) {
      p.stem_selection = p.stem_selection.flatMap((s) => {
        const r = rewriteSpec(s.when, (f, v) => (f === feature ? null : [f, v]));
        return r === "void" ? [] : [{ ...s, when: r }];
      });
    }
  }
  for (const w of out.words) {
    if (w.pos !== pos) continue;
    if (w.merge?.[feature]) delete w.merge[feature];
    if (w.overrides) {
      // An override naming this feature targeted specific cells that no longer exist.
      w.overrides = Object.fromEntries(Object.entries(w.overrides).filter(([k]) =>
        !specList(k.includes("=") ? k : "").some(([f]) => f === feature)));
      if (!Object.keys(w.overrides).length) delete w.overrides;
    }
  }
  return out;
}

export function moveParadigmFeature(file: File, pos: string, feature: string, index: number): File {
  const out = clone(file);
  const order = out.paradigms?.[pos];
  if (!order?.includes(feature)) throw new DictionaryError(`"${pos}" has no feature "${feature}"`);
  const rest = order.filter((f) => f !== feature);
  rest.splice(Math.max(0, Math.min(index, rest.length)), 0, feature);
  out.paradigms![pos] = rest;
  return out;
}

/** Classes and words that use a part of speech. */
export function partOfSpeechUsage(file: File, pos: string): { classes: string[]; words: number } {
  return { classes: posPatterns(file, pos), words: file.words.filter((w) => w.pos === pos).length };
}

export type FeatureRole = "inflected" | "intrinsic" | "none";

/** How a part of speech uses a feature: inflected for it, has one value of it (intrinsic), or not at all. */
export function featureRole(file: File, pos: string, feature: string): FeatureRole {
  if (file.paradigms?.[pos]?.includes(feature)) return "inflected";
  if (file.intrinsic?.[pos]?.includes(feature)) return "intrinsic";
  return "none";
}

/**
 * Change how a part of speech uses a feature. Becoming inflected adds a slot to its
 * base classes (see addParadigmFeature); leaving "inflected" removes the slots;
 * leaving "intrinsic" drops its lexemes' and classes' values for it.
 */
export function setFeatureRole(file: File, pos: string, feature: string, role: FeatureRole): File {
  if (!file.paradigms?.[pos]) throw new DictionaryError(`no part of speech "${pos}"`);
  featureDef(file, feature);
  const now = featureRole(file, pos, feature);
  if (now === role) return clone(file);
  let out = now === "inflected" ? removeParadigmFeature(file, pos, feature) : clone(file);
  if (now === "intrinsic") {
    out.intrinsic![pos] = out.intrinsic![pos]!.filter((f) => f !== feature);
    if (!out.intrinsic![pos]!.length) delete out.intrinsic![pos];
    const classes = new Set(posPatterns(out, pos));
    for (const [name, p] of Object.entries(out.patterns)) {
      if (classes.has(name) && p.intrinsic) { delete p.intrinsic[feature]; if (!Object.keys(p.intrinsic).length) delete p.intrinsic; }
    }
    for (const w of out.words) {
      if (w.pos === pos && w.intrinsic) { delete w.intrinsic[feature]; if (!Object.keys(w.intrinsic).length) delete w.intrinsic; }
    }
  }
  if (role === "inflected") out = addParadigmFeature(out, pos, feature);
  if (role === "intrinsic") {
    out.intrinsic ??= {};
    out.intrinsic[pos] = [...(out.intrinsic[pos] ?? []), feature];
  }
  return out;
}
