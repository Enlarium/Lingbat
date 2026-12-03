// Inflection patterns: inheritance, validation and form generation.

import {
  FeatureSpace, cellKey, layerMerges, parseSpec, resolveCell, specMatches,
  type Cell, type MergeTable, type Spec, type Values,
} from "./features.ts";
import { applyAll, applyFirst, compilePhonology, compileRuleList, type Rule } from "./rules.ts";
import { DictionaryError, type AffixValue, type MergeSpec, type PatternDef, type SlotDef } from "./types.ts";

export interface PatternContext {
  space: FeatureSpace;
  paradigms: Readonly<Record<string, readonly string[]>>;
  /** Part of speech -> intrinsic features (one value per lexeme, not inflected). */
  intrinsic: Readonly<Record<string, readonly string[]>>;
  languageMerges: MergeTable;
}

interface Slot {
  name: string;
  features: string[];
  affix: Map<string, string[]>;
  position: "prefix" | "suffix";
}

const MAX_VARIANTS = 64;

/** Merge a pattern with its ancestors. Returns the effective definition and the merge chain (root first). */
export function resolvePatternDef(
  name: string,
  defs: Readonly<Record<string, PatternDef>>,
  stack: string[] = [],
): { def: PatternDef; chain: Array<{ name: string; merge?: MergeSpec }> } {
  const own = defs[name];
  if (!own) throw new DictionaryError(`unknown pattern "${name}"`);
  if (typeof own !== "object") throw new DictionaryError(`pattern "${name}": must be an object`);
  if (stack.includes(name)) throw new DictionaryError(`patterns extend each other in a cycle: ${[...stack, name].join(" -> ")}`);
  let def: PatternDef = {};
  let chain: Array<{ name: string; merge?: MergeSpec }> = [];
  if (own.extends !== undefined) {
    if (typeof own.extends !== "string") throw new DictionaryError(`pattern "${name}": 'extends' must be a pattern name`);
    const parent = resolvePatternDef(own.extends, defs, [...stack, name]);
    def = { ...parent.def };
    chain = parent.chain;
  }
  for (const [key, value] of Object.entries(own)) {
    if (key === "extends" || key === "merge") continue;
    if ((key === "stems" || key === "forms") && def[key] && value && typeof value === "object") {
      def[key] = { ...(def[key] as object), ...(value as object) } as never;
    } else if (key === "affix_overrides" && def.affix_overrides && value && typeof value === "object") {
      const combined: Record<string, Record<string, AffixValue>> = { ...def.affix_overrides };
      for (const [slot, table] of Object.entries(value as Record<string, Record<string, AffixValue>>)) {
        combined[slot] = { ...(combined[slot] ?? {}), ...table };
      }
      def.affix_overrides = combined;
    } else {
      def[key] = value;
    }
  }
  delete def.extends;
  return { def, chain: [...chain, { name, merge: own.merge }] };
}

/** One cell of a paradigm under a merge table. */
export interface CellLayout {
  cell: Cell;
  /** The cell whose form it takes (itself unless merged). */
  values: Values;
  canonical: string;
  merged: boolean;
}

/** How a cell's forms are made from a lexeme's stems. */
interface Recipe {
  stem: string;
  /** Endings in slot order, each with its variants (empty strings left out). */
  parts: Array<{ position: "prefix" | "suffix"; variants: string[] }>;
  /** When there is one variant everywhere: what goes before and after the stem. */
  single: { pre: string; suf: string } | null;
  /** A class mistake found for this cell, thrown when a lexeme needs it. */
  error?: string;
}

export class CompiledPattern {
  readonly name: string;
  readonly pos: string | undefined;
  readonly kind: "forms" | "slots";
  readonly space: FeatureSpace;
  readonly order: readonly string[];
  readonly cells: readonly Cell[];
  readonly merges: MergeTable;
  /** Features this class doesn't inflect for (all values share the first value's form). */
  readonly uninflected: ReadonlySet<string>;
  /** Default intrinsic values for the class's lexemes. */
  readonly intrinsicDefaults: Readonly<Record<string, string>> | undefined;
  readonly intrinsicByPos: Readonly<Record<string, readonly string[]>>;
  /** The language's features (for a whole-form class, `space` holds only its "form" feature). */
  readonly languageSpace: FeatureSpace;
  /** Stem names this pattern can use, besides "default". */
  readonly stemNames: ReadonlySet<string>;
  private readonly formRules = new Map<string, Rule[]>();
  private readonly slots: Slot[] = [];
  private readonly stemRules = new Map<string, Rule[]>();
  private readonly stemSelection: Array<{ spec: Spec; stem: string }> = [];
  private readonly phonology: Rule[];
  private readonly boundary: string;
  /** Per merge table (the class's own, or a lexeme's): each cell's resolved values and canonical key. */
  private readonly layouts = new WeakMap<MergeTable, CellLayout[]>();
  /** Per canonical cell: the stem and endings it uses (the same for every lexeme). */
  private readonly recipes = new Map<string, Recipe>();

  constructor(name: string, defs: Readonly<Record<string, PatternDef>>, ctx: PatternContext) {
    const where = `pattern "${name}"`;
    const { def, chain } = resolvePatternDef(name, defs);
    this.name = name;
    if (def.pos !== undefined && typeof def.pos !== "string") throw new DictionaryError(`${where}: 'pos' must be a string`);
    this.pos = def.pos;

    if (def.forms && def.slots) throw new DictionaryError(`${where}: use either 'forms' or 'slots', not both`);
    if (def.forms) {
      if (typeof def.forms !== "object" || !Object.keys(def.forms).length) {
        throw new DictionaryError(`${where}: 'forms' must be a non-empty object`);
      }
      this.kind = "forms";
      this.space = new FeatureSpace({ form: { values: Object.keys(def.forms) } });
      this.order = ["form"];
      for (const [form, spec] of Object.entries(def.forms)) {
        this.formRules.set(form, compileRuleList(spec, `${where}, form "${form}"`));
      }
      this.boundary = def.boundary ?? "";
    } else if (def.slots) {
      this.kind = "slots";
      if (!this.pos) throw new DictionaryError(`${where}: a slot pattern needs 'pos' to know its paradigm`);
      const order = ctx.paradigms[this.pos];
      if (!order) throw new DictionaryError(`${where}: no paradigm defined for part of speech "${this.pos}"`);
      this.space = ctx.space;
      this.order = order;
      this.boundary = def.boundary ?? "+";
      this.compileSlots(def, where);
    } else {
      throw new DictionaryError(`${where}: needs 'forms' or 'slots'`);
    }
    if (typeof this.boundary !== "string") throw new DictionaryError(`${where}: 'boundary' must be a string`);

    // Derived stems and stem selection.
    if (def.stems !== undefined) {
      if (typeof def.stems !== "object" || def.stems === null) throw new DictionaryError(`${where}: 'stems' must be an object`);
      for (const [stem, spec] of Object.entries(def.stems)) {
        if (stem === "default") throw new DictionaryError(`${where}: "default" is the lexeme's own stem and can't be derived`);
        this.stemRules.set(stem, compileRuleList(spec, `${where}, stem "${stem}"`));
      }
    }
    const names = new Set(this.stemRules.keys());
    if (def.stem_selection !== undefined) {
      if (!Array.isArray(def.stem_selection)) throw new DictionaryError(`${where}: 'stem_selection' must be a list`);
      def.stem_selection.forEach((sel, i) => {
        const w = `${where}, stem_selection[${i}]`;
        if (!sel || typeof sel.stem !== "string" || !sel.stem) throw new DictionaryError(`${w}: needs a 'stem' name`);
        const spec = parseSpec(sel.when, `${w}.when`);
        this.space.checkSpec(spec, `${w}.when`, this.order);
        this.stemSelection.push({ spec, stem: sel.stem });
        if (sel.stem !== "default") names.add(sel.stem);
      });
    }
    this.stemNames = names;
    this.phonology = compilePhonology(def.phonology, `${where}, phonology`);

    let merges = this.kind === "slots" ? ctx.languageMerges : new Map();
    for (const link of chain) {
      merges = layerMerges(merges, link.merge, "pattern", link.name, this.space, `pattern "${link.name}"`);
    }
    // Features the class doesn't inflect for: every value takes the first value's form.
    const uninflected = def.uninflected ?? [];
    if (!Array.isArray(uninflected) || !uninflected.every((f) => typeof f === "string")) {
      throw new DictionaryError(`${where}: 'uninflected' must be a list of features`);
    }
    for (const f of uninflected) {
      if (!this.order.includes(f)) throw new DictionaryError(`${where}: 'uninflected' names "${f}", which isn't in the ${this.pos ?? "class's"} paradigm`);
      const values = this.space.get(f).values;
      merges = layerMerges(merges, { [f]: Object.fromEntries(values.slice(1).map((v) => [v, values[0]!])) }, "pattern", name, this.space, where);
    }
    this.uninflected = new Set(uninflected);
    this.merges = merges;
    // The class's default intrinsic values, for its lexemes.
    this.intrinsicByPos = ctx.intrinsic;
    this.languageSpace = ctx.space;
    const allowed = [...(this.pos ? ctx.intrinsic[this.pos] ?? [] : []), ...uninflected];
    if (def.intrinsic !== undefined) {
      if (!def.intrinsic || typeof def.intrinsic !== "object" || Array.isArray(def.intrinsic)) throw new DictionaryError(`${where}: 'intrinsic' must be an object`);
      for (const [f, v] of Object.entries(def.intrinsic)) {
        if (!allowed.includes(f)) throw new DictionaryError(`${where}: "${f}" isn't an intrinsic feature of this class${allowed.length ? ` (${allowed.join(", ")})` : " (there are none)"}`);
        if (typeof v !== "string" || !ctx.space.get(f).values.includes(v)) throw new DictionaryError(`${where}: "${v}" is not a value of "${f}"`);
      }
    }
    this.intrinsicDefaults = def.intrinsic ? { ...def.intrinsic } : undefined;
    this.cells = this.space.enumerate(this.order);
    // Catch merges that break a cell now, not when a word first uses the pattern.
    for (const cell of this.cells) {
      try {
        resolveCell(this.space, this.order, cell.values, this.merges);
      } catch (e) {
        if (e instanceof DictionaryError) throw new DictionaryError(`${where}: ${cell.key}: ${e.message}`);
        throw e;
      }
    }
    if (this.kind === "slots") this.checkSlotCoverage(where);
  }

  private compileSlots(def: PatternDef, where: string): void {
    if (!Array.isArray(def.slots) || def.slots.length === 0) throw new DictionaryError(`${where}: 'slots' must be a non-empty list`);
    const overrides = { ...(def.affix_overrides ?? {}) };
    def.slots.forEach((raw: SlotDef, i) => {
      const w = `${where}, slot ${i}`;
      if (!raw || !Array.isArray(raw.features) || raw.features.length === 0) throw new DictionaryError(`${w}: 'features' must be a non-empty list`);
      for (const f of raw.features) {
        if (!this.order.includes(f)) throw new DictionaryError(`${w}: feature "${f}" is not in the ${this.pos} paradigm`);
      }
      const name = raw.name ?? raw.features.join("+");
      if (this.slots.some((s) => s.name === name)) throw new DictionaryError(`${w}: two slots named "${name}"`);
      const position = raw.position ?? "suffix";
      if (position !== "prefix" && position !== "suffix") throw new DictionaryError(`${w}: position must be "prefix" or "suffix"`);
      if (!raw.affix || typeof raw.affix !== "object") throw new DictionaryError(`${w}: 'affix' must be an object`);
      const table: Record<string, AffixValue> = { ...raw.affix, ...(overrides[name] ?? {}) };
      delete overrides[name];
      const affix = new Map<string, string[]>();
      for (const [key, value] of Object.entries(table)) {
        const variants = Array.isArray(value) ? value : [value];
        if (!variants.length || !variants.every((v) => typeof v === "string")) {
          throw new DictionaryError(`${w} ("${name}"): affix "${key}" must be a string or a non-empty list of strings`);
        }
        affix.set(key, [...new Set(variants)]);
      }
      this.slots.push({ name, features: [...raw.features], affix, position });
    });
    const unknown = Object.keys(overrides);
    if (unknown.length) throw new DictionaryError(`${where}: affix_overrides names unknown slot(s): ${unknown.join(", ")}`);
  }

  private slotKey(slot: Slot, values: Readonly<Values>): string | null {
    const present = slot.features.filter((f) => values[f] !== undefined);
    return present.length ? present.map((f) => values[f]).join(".") : null;
  }

  /** Every cell has an affix in every slot, and every affix key is reachable (catches typos). */
  private checkSlotCoverage(where: string): void {
    // Only cells that keep their own form need endings; merged-away cells borrow theirs.
    const own = this.cells.filter((c) => cellKey(this.order, resolveCell(this.space, this.order, c.values, this.merges)) === c.key);
    for (const slot of this.slots) {
      const used = new Set<string>();
      const missing = new Set<string>();
      for (const cell of this.cells) {
        const key = this.slotKey(slot, cell.values);
        if (key === null) continue;
        if (slot.affix.has(key)) used.add(key);
        else if (slot.affix.has("*")) used.add("*");
        else if (own.includes(cell)) missing.add(key);
      }
      if (missing.size) {
        throw new DictionaryError(`${where}, slot "${slot.name}": no affix for ${[...missing].slice(0, 8).map((k) => `"${k}"`).join(", ")}${missing.size > 8 ? ` and ${missing.size - 8} more` : ""}`);
      }
      const unused = [...slot.affix.keys()].filter((k) => !used.has(k) && k !== "*");
      if (unused.length) {
        throw new DictionaryError(`${where}, slot "${slot.name}": affix key(s) never used: ${unused.map((k) => `"${k}"`).join(", ")} (keys are the slot's values joined by ".")`);
      }
    }
  }

  /** The slots with their final affix tables (inherited affixes and affix_overrides applied). */
  get slotTable(): Array<{ name: string; features: string[]; position: "prefix" | "suffix"; affix: Record<string, string[]> }> {
    return this.slots.map((s) => ({
      name: s.name, features: [...s.features], position: s.position,
      affix: Object.fromEntries([...s.affix].map(([k, v]) => [k, [...v]])),
    }));
  }

  /** Base stem plus every named stem (derived by rule, or supplied by the word). */
  deriveStems(stem: string, given: Readonly<Record<string, string>> = {}): Record<string, string> {
    const out: Record<string, string> = { default: stem };
    for (const [name, rules] of this.stemRules) out[name] = applyFirst(rules, stem) ?? stem;
    Object.assign(out, given);
    return out;
  }

  /** Surface forms for one (already merge-resolved) cell; null if the cell has no form. */
  generate(stems: Readonly<Record<string, string>>, values: Readonly<Values>): string[] | null {
    if (this.kind === "forms") {
      const raw = applyFirst(this.formRules.get(values.form!)!, stems.default!);
      return raw === null ? null : [this.finish(raw)];
    }
    const stemName = this.stemSelection.find((s) => specMatches(s.spec, values))?.stem ?? "default";
    const base = stems[stemName];
    if (base === undefined) {
      throw new DictionaryError(`pattern "${this.name}" needs a "${stemName}" stem for ${cellKey(this.order, values)}; give the lexeme "stems": {"${stemName}": "..."}`);
    }
    let combos: Array<{ pre: string[]; suf: string[] }> = [{ pre: [], suf: [] }];
    for (const slot of this.slots) {
      const key = this.slotKey(slot, values);
      if (key === null) continue;
      const variants = slot.affix.get(key) ?? slot.affix.get("*");
      if (!variants) {
        throw new DictionaryError(`class "${this.name}" has no ending for ${key} (slot "${slot.name}"): the class merges that form away, but this lexeme un-merges it`);
      }
      const next: typeof combos = [];
      for (const c of combos) {
        for (const v of variants) {
          if (v === "") next.push(c);
          else if (slot.position === "prefix") next.push({ pre: [v, ...c.pre], suf: c.suf });
          else next.push({ pre: c.pre, suf: [...c.suf, v] });
        }
      }
      combos = next;
      if (combos.length > MAX_VARIANTS) throw new DictionaryError(`pattern "${this.name}": more than ${MAX_VARIANTS} variants for one cell`);
    }
    const out = combos.map((c) => this.finish([...c.pre, base, ...c.suf].join(this.boundary)));
    return [...new Set(out)];
  }

  /**
   * Every cell under a merge table (the class's own, or a lexeme's with its special
   * merges): worked out once per table and shared, since it doesn't depend on the stem.
   */
  layout(merges: MergeTable): readonly CellLayout[] {
    let out = this.layouts.get(merges);
    if (!out) {
      out = this.cells.map((cell) => {
        const values = resolveCell(this.space, this.order, cell.values, merges);
        const canonical = cellKey(this.order, values);
        return { cell, values, canonical, merged: canonical !== cell.key };
      });
      this.layouts.set(merges, out);
    }
    return out;
  }

  /** Like generate(), for a cell from layout(): its stem and endings are worked out once per class. */
  generateCell(stems: Readonly<Record<string, string>>, cell: CellLayout): string[] | null {
    if (this.kind === "forms") return this.generate(stems, cell.values);
    let r = this.recipes.get(cell.canonical);
    if (!r) {
      r = this.recipe(cell.values);
      this.recipes.set(cell.canonical, r);
    }
    const base = stems[r.stem];
    if (base === undefined) {
      throw new DictionaryError(`pattern "${this.name}" needs a "${r.stem}" stem for ${cell.canonical}; give the lexeme "stems": {"${r.stem}": "..."}`);
    }
    if (r.error) throw new DictionaryError(r.error);
    if (r.single) return [this.finish(r.single.pre + base + r.single.suf)];
    let combos: Array<{ pre: string[]; suf: string[] }> = [{ pre: [], suf: [] }];
    for (const part of r.parts) {
      const next: typeof combos = [];
      for (const c of combos) {
        for (const v of part.variants) {
          if (v === "") next.push(c);
          else if (part.position === "prefix") next.push({ pre: [v, ...c.pre], suf: c.suf });
          else next.push({ pre: c.pre, suf: [...c.suf, v] });
        }
      }
      combos = next;
      if (combos.length > MAX_VARIANTS) throw new DictionaryError(`pattern "${this.name}": more than ${MAX_VARIANTS} variants for one cell`);
    }
    return [...new Set(combos.map((c) => this.finish([...c.pre, base, ...c.suf].join(this.boundary))))];
  }

  private recipe(values: Readonly<Values>): Recipe {
    const stem = this.stemSelection.find((s) => specMatches(s.spec, values))?.stem ?? "default";
    const parts: Recipe["parts"] = [];
    for (const slot of this.slots) {
      const key = this.slotKey(slot, values);
      if (key === null) continue;
      const variants = slot.affix.get(key) ?? slot.affix.get("*");
      if (!variants) {
        return { stem, parts, single: null, error: `class "${this.name}" has no ending for ${key} (slot "${slot.name}"): the class merges that form away, but this lexeme un-merges it` };
      }
      parts.push({ position: slot.position, variants });
    }
    let single: Recipe["single"] = null;
    if (parts.every((p) => p.variants.length === 1)) {
      const b = this.boundary;
      const pre = parts.filter((p) => p.position === "prefix" && p.variants[0] !== "").map((p) => p.variants[0]!).reverse();
      const suf = parts.filter((p) => p.position === "suffix" && p.variants[0] !== "").map((p) => p.variants[0]!);
      single = { pre: pre.map((v) => v + b).join(""), suf: suf.map((v) => b + v).join("") };
    }
    return { stem, parts, single };
  }

  private finish(s: string): string {
    s = applyAll(this.phonology, s);
    return this.boundary ? s.split(this.boundary).join("") : s;
  }
}
