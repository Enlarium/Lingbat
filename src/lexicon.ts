// The dictionary: words, their paradigms, and the collision index.

import {
  EMPTY_MERGES, FeatureSpace, cellKey, layerMerges, parseSpec, resolveCell, specMatches, specToString,
  type MergeTable, type Spec,
} from "./features.ts";
import { Orthography, type SpellingProblem } from "./orthography.ts";
import { CompiledPattern, type PatternContext } from "./patterns.ts";
import { migratePatternV1 } from "./rules.ts";
import {
  CollisionError, DictionaryError, FORMAT_VERSION,
  type Collision, type DictionaryFile, type Occurrence, type OrthographyDef, type OverrideValue, type ParadigmCell,
  type PatternDef, type WordDef,
} from "./types.ts";

interface CompiledOverride {
  key: string;
  spec: Spec;
  value: OverrideValue;
}

interface Entry {
  id: number;
  def: WordDef;
  label: string;
  pattern: CompiledPattern;
  merges: MergeTable;
  overrides: CompiledOverride[];
  paradigm: ParadigmCell[];
  /** Comparison keys of its forms in the collision index (for removing it quickly). */
  keys?: string[];
  /** Its definition, stably serialized (worked out when first needed). */
  sig?: string;
}

export interface WordView {
  id: number;
  stem: string;
  pos: string;
  pattern: string;
  gloss?: string;
  label: string;
  def: WordDef;
}

/** Everything the statistics module needs about one word. */
export interface WordAnalysis {
  word: WordView;
  pattern: CompiledPattern;
  merges: MergeTable;
  overrides: ReadonlyArray<{ spec: string; value: OverrideValue }>;
  paradigm: readonly ParadigmCell[];
}

const clone = <T>(x: T): T => structuredClone(x);

function stableStringify(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(stableStringify).join(",")}]`;
  if (x && typeof x === "object") {
    return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((x as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(x);
}

/** Occurrences in a fixed order (by lexeme, then as generated), whatever order they were indexed in. */
const ordered = (occs: readonly Occurrence[]): Occurrence[] => (clone(occs) as Occurrence[]).sort((a, b) => a.wordId - b.wordId);

function collisionsIn(index: ReadonlyMap<string, Occurrence[]>): Collision[] {
  const out: Collision[] = [];
  for (const [key, occs] of index) {
    if (new Set(occs.map((o) => o.wordId)).size > 1) out.push({ key, occurrences: ordered(occs) });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Bring older files up to date, in place:
 * - language-wide merges move into each base class (no `extends`) whose part of
 *   speech has that feature; the class's own entries win, as they did before;
 * - `inherent` (an older name) becomes `intrinsic`, and a lexeme's text `notes` its `note`.
 */
export function upgradeDictionary(file: DictionaryFile): void {
  const lang = file.merge;
  if (lang && Object.keys(lang).length) {
    for (const p of Object.values(file.patterns ?? {})) {
      if (!p || p.extends !== undefined || !Array.isArray(p.slots) || !p.pos) continue;
      const order = file.paradigms?.[p.pos] ?? [];
      for (const [f, table] of Object.entries(lang)) {
        if (!order.includes(f)) continue;
        p.merge ??= {};
        p.merge[f] = { ...table, ...(p.merge[f] ?? {}) };
      }
    }
  }
  delete file.merge;
  for (const holder of [...Object.values(file.patterns ?? {}), ...(file.words ?? [])] as Array<Record<string, unknown>>) {
    if (holder && holder.inherent !== undefined && holder.intrinsic === undefined) {
      holder.intrinsic = holder.inherent;
      delete holder.inherent;
    }
  }
  // Files from before parts of speech declared intrinsic features: infer them from the values in use.
  if (file.intrinsic === undefined) {
    const posOf = (name: string, seen = new Set<string>()): string | undefined => {
      const p = file.patterns?.[name];
      if (!p || seen.has(name)) return undefined;
      seen.add(name);
      return p.pos ?? (p.extends ? posOf(p.extends, new Set(seen)) : undefined);
    };
    const found: Record<string, string[]> = {};
    const note = (pos: string | undefined, values: unknown) => {
      if (!pos || !file.paradigms?.[pos] || !values || typeof values !== "object") return;
      for (const f of Object.keys(values)) {
        if (!file.features?.[f] || file.paradigms[pos]!.includes(f)) continue;
        (found[pos] ??= []).includes(f) || found[pos]!.push(f);
      }
    };
    for (const [name, p] of Object.entries(file.patterns ?? {})) note(posOf(name), p?.intrinsic);
    for (const w of file.words ?? []) note(w?.pos, w?.intrinsic);
    if (Object.keys(found).length) file.intrinsic = found;
  }
  for (const w of (file.words ?? []) as Array<Record<string, unknown>>) {
    if (w && typeof w.notes === "string" && w.note === undefined) {
      w.note = w.notes;
      delete w.notes;
    }
  }
}

/** Features, parts of speech (inflected and intrinsic features), checked. */
function buildContext(file: DictionaryFile): PatternContext {
  const space = new FeatureSpace(file.features ?? {});
  const paradigms = file.paradigms ?? {};
  for (const [pos, order] of Object.entries(paradigms)) space.checkOrder(order, `part of speech "${pos}"`);
  const intrinsic = file.intrinsic ?? {};
  if (typeof intrinsic !== "object" || Array.isArray(intrinsic)) throw new DictionaryError("'intrinsic' must be an object");
  for (const [pos, list] of Object.entries(intrinsic)) {
    const where = `part of speech "${pos}"`;
    if (!paradigms[pos]) throw new DictionaryError(`${where}: intrinsic features for an unknown part of speech`);
    if (!Array.isArray(list)) throw new DictionaryError(`${where}: intrinsic features must be a list`);
    for (const f of list) {
      space.get(f);
      if (paradigms[pos]!.includes(f)) throw new DictionaryError(`${where}: "${f}" can't be both inflected and intrinsic`);
    }
    if (new Set(list).size !== list.length) throw new DictionaryError(`${where}: an intrinsic feature is listed twice`);
  }
  return { space, paradigms, intrinsic, languageMerges: EMPTY_MERGES };
}

/** Check intrinsic values against the features allowed for them. */
function checkIntrinsic(values: unknown, allowed: readonly string[], space: FeatureSpace, where: string): void {
  if (values === undefined) return;
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new DictionaryError(`${where}: 'intrinsic' must be an object`);
  for (const [f, v] of Object.entries(values)) {
    if (!allowed.includes(f)) {
      throw new DictionaryError(`${where}: "${f}" isn't an intrinsic feature here${allowed.length ? ` (${allowed.join(", ")})` : " (there are none)"}`);
    }
    if (typeof v !== "string" || !space.get(f).values.includes(v)) throw new DictionaryError(`${where}: "${v}" is not a value of "${f}"`);
  }
}

function checkPatternName(name: string): void {
  if (typeof name !== "string" || !name.trim() || name !== name.trim()) {
    throw new DictionaryError(`pattern name ${JSON.stringify(name)} must be non-empty, without spaces at either end`);
  }
}

export class Lexicon {
  orthography: Orthography;
  space: FeatureSpace;
  /** Format version of the data this was loaded from (1 = Python version). */
  readonly loadedVersion: number;
  /** True when there are changes not yet saved. */
  dirty = false;

  private raw: Record<string, unknown>;
  private ctx: PatternContext;
  private readonly patternDefs: Record<string, PatternDef>;
  private readonly patterns = new Map<string, CompiledPattern>();
  private readonly entries = new Map<number, Entry>();
  private readonly index = new Map<string, Occurrence[]>();
  private nextId = 1;
  /** Lexemes whose forms aren't worked out yet (deferForms), in order. */
  private readonly pending = new Set<number>();

  /**
   * Build from parsed JSON. Existing collisions are loaded, not rejected.
   *
   * `deferForms`: check the lexemes but leave working out their forms for later, so a
   * large language opens at once. A lexeme's forms are worked out when first asked
   * for; workOnForms() does the rest a little at a time (e.g. while the page is idle);
   * anything that needs every form (collisions, spelling, statistics, changes) finishes
   * the rest first. Use it only for data this program saved: a mistake that only
   * working out the forms finds (an override for a merged cell) then shows up late.
   */
  constructor(data: unknown = { patterns: {}, words: [] }, opts: { deferForms?: boolean } = {}) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new DictionaryError("top level must be an object");
    const file = clone(data) as DictionaryFile;
    const version = file.format_version ?? 1;
    if (version !== 1 && version !== FORMAT_VERSION) {
      throw new DictionaryError(`unsupported format_version ${version} (this version reads 1 and ${FORMAT_VERSION})`);
    }
    this.loadedVersion = version;
    upgradeDictionary(file);
    const patterns = file.patterns ?? {};
    if (typeof patterns !== "object" || Array.isArray(patterns)) throw new DictionaryError("'patterns' must be an object");
    if (version === 1) {
      for (const [name, def] of Object.entries(patterns)) {
        patterns[name] = migratePatternV1(def as Record<string, unknown>) as PatternDef;
      }
    }
    const words = file.words ?? [];
    if (!Array.isArray(words)) throw new DictionaryError("'words' must be a list");

    this.orthography = new Orthography(file.orthography);
    this.ctx = buildContext(file);
    this.space = this.ctx.space;

    this.patternDefs = patterns;
    for (const name of Object.keys(patterns)) this.patterns.set(name, new CompiledPattern(name, patterns, this.ctx));

    const { patterns: _p, words: _w, ...rest } = file;
    this.raw = rest;

    words.forEach((w, i) => {
      try {
        const e = this.compileWord(w, this.nextId, this.patterns, true, !opts.deferForms);
        if (opts.deferForms) {
          this.entries.set(e.id, e);
          this.nextId = Math.max(this.nextId, e.id + 1);
          this.pending.add(e.id);
        } else {
          this.insert(e);
        }
      } catch (e) {
        if (e instanceof DictionaryError) throw new DictionaryError(`words[${i}]: ${e.message}`);
        throw e;
      }
    });
  }

  static fromJSON(text: string, opts: { deferForms?: boolean } = {}): Lexicon {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new DictionaryError(`invalid JSON: ${(e as Error).message}`);
    }
    return new Lexicon(data, opts);
  }

  // ---- forms worked out later (deferForms) ---------------------------------------

  /** How many lexemes' forms are still to be worked out. */
  get pendingForms(): number {
    return this.pending.size;
  }

  /**
   * Work out the forms of up to `count` more lexemes; returns how many are left. A
   * lexeme whose forms can't be made throws a DictionaryError naming it.
   */
  workOnForms(count = 200): number {
    for (const id of this.pending) {
      if (count-- <= 0) break;
      this.build(this.entries.get(id)!);
    }
    return this.pending.size;
  }

  private build(e: Entry): void {
    if (!this.pending.has(e.id)) return;
    try {
      e.paradigm = this.buildParadigm(e);
    } catch (err) {
      if (err instanceof DictionaryError) throw new DictionaryError(`lexeme ${e.label}: ${err.message.startsWith(e.label) ? err.message.slice(e.label.length + 2) : err.message}`);
      throw err;
    }
    this.pending.delete(e.id);
    this.insert(e);
  }

  /** Finish every lexeme's forms (before anything that needs them all). */
  private complete(): void {
    if (this.pending.size) this.workOnForms(Infinity);
  }

  // ---- words -------------------------------------------------------------

  /**
   * `owned`: the input is a private copy already (when loading), so it isn't copied again.
   * `forms`: false leaves the paradigm empty, to be built later (deferForms).
   */
  private compileWord(input: unknown, id: number, patterns: ReadonlyMap<string, CompiledPattern> = this.patterns, owned = false, forms = true): Entry {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new DictionaryError("a lexeme must be an object");
    const def = (owned ? input : clone(input)) as WordDef;
    for (const k of ["stem", "pos", "pattern"] as const) {
      if (typeof def[k] !== "string" || !def[k]) throw new DictionaryError(`'${k}' must be a non-empty string`);
    }
    if (def.gloss !== undefined && typeof def.gloss !== "string") throw new DictionaryError("'gloss' must be a string");
    const label = `${def.stem} (${def.pos}${def.gloss ? `, "${def.gloss}"` : ""})`;
    const pattern = patterns.get(def.pattern);
    if (!pattern) throw new DictionaryError(`${label}: unknown pattern "${def.pattern}"`);
    if (pattern.pos !== undefined && pattern.pos !== def.pos) {
      throw new DictionaryError(`${label}: pattern "${pattern.name}" is for ${pattern.pos}, not ${def.pos}`);
    }

    if (def.stems !== undefined) {
      if (typeof def.stems !== "object" || def.stems === null) throw new DictionaryError(`${label}: 'stems' must be an object`);
      for (const [name, s] of Object.entries(def.stems)) {
        if (name === "default") throw new DictionaryError(`${label}: use 'stem' for the default stem`);
        if (!pattern.stemNames.has(name)) {
          throw new DictionaryError(`${label}: pattern "${pattern.name}" never uses a stem called "${name}"`);
        }
        if (typeof s !== "string" || !s) throw new DictionaryError(`${label}: stem "${name}" must be a non-empty string`);
      }
    }

    checkIntrinsic(def.intrinsic, this.intrinsicFeaturesOf(def.pos, pattern), pattern.languageSpace, label);
    if (def.note !== undefined && typeof def.note !== "string") throw new DictionaryError(`${label}: 'note' must be text`);
    const merges = layerMerges(pattern.merges, def.merge, "word", label, pattern.space, label);

    const overrides: CompiledOverride[] = [];
    for (const [key, value] of Object.entries(def.overrides ?? {})) {
      const where = `${label}, override "${key}"`;
      const specText = pattern.kind === "forms" && !key.includes("=") ? `form=${key}` : key;
      const spec = parseSpec(specText, where);
      pattern.space.checkSpec(spec, where, pattern.order);
      const ok = value === null ||
        (typeof value === "string" && value.length > 0) ||
        (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.length > 0));
      if (!ok) throw new DictionaryError(`${where}: must be a non-empty string, a list of them, or null`);
      overrides.push({ key, spec, value });
    }

    const entry: Entry = { id, def, label, pattern, merges, overrides, paradigm: [] };
    if (forms) entry.paradigm = this.buildParadigm(entry);
    return entry;
  }

  private buildParadigm(e: Entry): ParadigmCell[] {
    const { pattern, merges, overrides } = e;
    const stems = pattern.deriveStems(e.def.stem, e.def.stems);
    const canon = new Map<string, { forms: string[]; status: ParadigmCell["status"] }>();
    const used = new Set<number>();
    const cells: ParadigmCell[] = [];
    for (const cell of pattern.cells) {
      const values = resolveCell(pattern.space, pattern.order, cell.values, merges);
      const canonical = cellKey(pattern.order, values);
      let result = canon.get(canonical);
      if (!result) {
        // Most specific override wins; on a tie, the later one.
        let best = -1;
        overrides.forEach((o, i) => {
          if (specMatches(o.spec, values) && (best < 0 || o.spec.size >= overrides[best]!.spec.size)) best = i;
        });
        if (best >= 0) {
          used.add(best);
          const v = overrides[best]!.value;
          result = v === null
            ? { forms: [], status: "missing" }
            : { forms: [...new Set(Array.isArray(v) ? v : [v])], status: "override" };
        } else {
          const forms = pattern.generate(stems, values);
          result = forms ? { forms, status: "regular" } : { forms: [], status: "missing" };
        }
        canon.set(canonical, result);
      }
      cells.push({ key: cell.key, values: cell.values, canonical, merged: canonical !== cell.key, ...result });
    }
    overrides.forEach((o, i) => {
      if (!used.has(i)) {
        throw new DictionaryError(`${e.label}: override "${o.key}" applies to no form (are those forms merged into others?)`);
      }
    });
    return cells;
  }

  private occurrences(e: Entry): Occurrence[] {
    const fills = new Map<string, string[]>();
    for (const c of e.paradigm) if (c.merged) fills.set(c.canonical, [...(fills.get(c.canonical) ?? []), c.key]);
    const out: Occurrence[] = [];
    for (const c of e.paradigm) {
      if (c.merged) continue;
      for (const surface of c.forms) {
        out.push({ wordId: e.id, word: e.label, cell: c.key, surface, alsoFills: fills.get(c.key) ?? [] });
      }
    }
    return out;
  }

  private insert(e: Entry): void {
    this.entries.set(e.id, e);
    this.nextId = Math.max(this.nextId, e.id + 1);
    const keys = new Set<string>();
    for (const o of this.occurrences(e)) {
      const k = this.key(o.surface);
      keys.add(k);
      const list = this.index.get(k);
      if (list) list.push(o);
      else this.index.set(k, [o]);
    }
    e.keys = [...keys];
  }

  private sigOf(e: Entry): string {
    return (e.sig ??= stableStringify(e.def));
  }

  private view(e: Entry): WordView {
    return {
      id: e.id, stem: e.def.stem, pos: e.def.pos, pattern: e.def.pattern,
      ...(e.def.gloss !== undefined ? { gloss: e.def.gloss } : {}),
      label: e.label, def: clone(e.def),
    };
  }

  // ---- queries -------------------------------------------------------------

  key(surface: string): string {
    return this.orthography.key(surface);
  }

  /** How many lexemes there are (quicker than words.length). */
  get wordCount(): number {
    return this.entries.size;
  }

  get words(): WordView[] {
    return [...this.entries.values()].map((e) => this.view(e));
  }

  get patternNames(): string[] {
    return [...this.patterns.keys()];
  }

  getPattern(name: string): CompiledPattern | undefined {
    return this.patterns.get(name);
  }

  getWord(id: number): WordView | undefined {
    const e = this.entries.get(id);
    return e && this.view(e);
  }

  find(stem: string, pos?: string): WordView[] {
    const k = this.key(stem);
    return [...this.entries.values()]
      .filter((e) => this.key(e.def.stem) === k && (pos === undefined || e.def.pos === pos))
      .map((e) => this.view(e));
  }

  /** Every cell of a word, including merged cells (which repeat their canonical form). */
  paradigm(id: number): ParadigmCell[] {
    const e = this.entries.get(id);
    if (!e) throw new DictionaryError(`no lexeme with id ${id}`);
    this.build(e);
    return clone(e.paradigm);
  }

  /** Which words and cells produce this surface form? */
  lookup(surface: string): Occurrence[] {
    this.complete();
    return clone(this.index.get(this.key(surface)) ?? []);
  }

  /** Every form (merged cells counted once) that breaks a spelling rule of the alphabet. */
  spellingProblems(): Array<{ wordId: number; word: string; cell: string; surface: string; problems: SpellingProblem[] }> {
    this.complete();
    const out = [];
    for (const e of this.entries.values()) {
      for (const c of e.paradigm) {
        if (c.merged) continue;
        for (const surface of c.forms) {
          const problems = this.orthography.check(surface);
          if (problems.length) out.push({ wordId: e.id, word: e.label, cell: c.key, surface, problems });
        }
      }
    }
    return out;
  }

  /** Surfaces produced by two or more different words. Repeats inside one word are fine. */
  findCollisions(): Collision[] {
    this.complete();
    return collisionsIn(this.index);
  }

  /** The collisions one lexeme is part of (as findCollisions() would list them), quickly. */
  collisionsOf(id: number): Collision[] {
    this.complete();
    const e = this.entries.get(id);
    if (!e) throw new DictionaryError(`no lexeme with id ${id}`);
    const out: Collision[] = [];
    for (const key of e.keys ?? []) {
      const occs = this.index.get(key) ?? [];
      if (new Set(occs.map((o) => o.wordId)).size > 1) out.push({ key, occurrences: ordered(occs) });
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  private collisionsFor(e: Entry): Collision[] {
    this.complete();
    const byKey = new Map<string, Occurrence[]>();
    for (const o of this.occurrences(e)) {
      const k = this.key(o.surface);
      byKey.set(k, [...(byKey.get(k) ?? []), o]);
    }
    const out: Collision[] = [];
    for (const [key, mine] of byKey) {
      const others = (this.index.get(key) ?? []).filter((o) => o.wordId !== e.id);
      if (others.length) out.push({ key, occurrences: clone([...others, ...mine]) });
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /** Collisions a word would cause, without adding it. */
  checkWord(def: WordDef): Collision[] {
    return this.collisionsFor(this.compileWord(def, -1));
  }

  /** Generate a word's paradigm without adding it (e.g. for a live preview). */
  preview(def: WordDef): ParadigmCell[] {
    return this.compileWord(def, -1).paradigm;
  }

  // ---- changes -------------------------------------------------------------

  /**
   * Add a word. If any of its forms collide with other words' forms, throws
   * CollisionError and adds nothing, unless allowCollisions is set.
   */
  addWord(def: WordDef, opts: { allowCollisions?: boolean } = {}): { id: number; collisions: Collision[] } {
    const entry = this.compileWord(def, this.nextId);
    const sig = this.sigOf(entry);
    for (const e of this.entries.values()) {
      if (this.sigOf(e) === sig) throw new DictionaryError(`${entry.label} with an identical definition already exists`);
    }
    const collisions = this.collisionsFor(entry);
    if (collisions.length && !opts.allowCollisions) throw new CollisionError(collisions);
    this.insert(entry);
    this.dirty = true;
    return { id: entry.id, collisions };
  }

  /**
   * Replace a lexeme's definition (keeps its id and position). Throws CollisionError
   * only for collisions the change adds (a form newly shared, or shared with more
   * lexemes than before), unless allowCollisions; returns all its collisions.
   */
  updateWord(id: number, def: WordDef, opts: { allowCollisions?: boolean } = {}): Collision[] {
    const old = this.entries.get(id);
    if (!old) throw new DictionaryError(`no lexeme with id ${id}`);
    const entry = this.compileWord(def, id);
    const collisions = this.collisionsFor(entry);
    const others = (c: Collision) => new Set(c.occurrences.filter((o) => o.wordId !== id).map((o) => o.wordId));
    const before = new Map(this.collisionsFor(old).map((c) => [c.key, others(c)]));
    const added = collisions.filter((c) => [...others(c)].some((w) => !before.get(c.key)?.has(w)));
    if (added.length && !opts.allowCollisions) throw new CollisionError(added);
    this.unindex(id);
    this.insert(entry);
    this.dirty = true;
    return collisions;
  }

  removeWord(id: number): boolean {
    if (!this.entries.has(id)) return false;
    if (this.pending.delete(id)) { this.entries.delete(id); this.dirty = true; return true; }
    this.unindex(id);
    this.entries.delete(id);
    this.dirty = true;
    return true;
  }

  /** Remove every word with this stem and part of speech (and gloss, if given). */
  removeWhere(stem: string, pos: string, gloss?: string): number {
    const ids = this.find(stem, pos).filter((w) => gloss === undefined || w.gloss === gloss).map((w) => w.id);
    ids.forEach((id) => this.removeWord(id));
    return ids.length;
  }

  private unindex(id: number): void {
    const keys = this.entries.get(id)?.keys ?? [...this.index.keys()];
    for (const k of keys) {
      const occs = this.index.get(k);
      if (!occs) continue;
      const kept = occs.filter((o) => o.wordId !== id);
      if (kept.length) this.index.set(k, kept);
      else this.index.delete(k);
    }
  }

  // ---- patterns (inflection classes) ----------------------------------------

  /**
   * Features a lexeme of this part of speech and class has one value of: the part of
   * speech's intrinsic features, then any its class doesn't inflect for.
   */
  intrinsicFeaturesOf(pos: string, pattern?: CompiledPattern | string): string[] {
    const p = typeof pattern === "string" ? this.patterns.get(pattern) : pattern;
    const own = (p ? p.intrinsicByPos : this.ctx.intrinsic)[pos] ?? [];
    return [...own, ...[...(p?.uninflected ?? [])].filter((f) => !own.includes(f))];
  }

  /** A lexeme's intrinsic values: its class's defaults, then its own. */
  intrinsicValues(id: number): Record<string, string> {
    const e = this.entries.get(id);
    if (!e) throw new DictionaryError(`no lexeme with id ${id}`);
    return { ...(e.pattern.intrinsicDefaults ?? {}), ...(e.def.intrinsic ?? {}) };
  }

  /** Intrinsic features of each part of speech. */
  get intrinsicByPos(): Readonly<Record<string, readonly string[]>> {
    return this.ctx.intrinsic;
  }

  /** A pattern's own definition, as stored (not merged with what it extends). */
  patternDef(name: string): PatternDef | undefined {
    const d = this.patternDefs[name];
    return d && clone(d);
  }

  /** Who depends on a pattern: words using it directly, and patterns that extend it. */
  patternUsage(name: string): { words: number; extendedBy: string[] } {
    return {
      words: [...this.entries.values()].filter((e) => e.def.pattern === name).length,
      extendedBy: Object.entries(this.patternDefs).filter(([, d]) => d.extends === name).map(([n]) => n),
    };
  }

  /**
   * Generate a sample word with a draft pattern, without changing anything. The
   * draft may be new or replace an existing pattern of that name.
   */
  previewPattern(name: string, def: PatternDef, word: Omit<WordDef, "pos" | "pattern"> & { pos?: string }):
    { pattern: CompiledPattern; cells: ParadigmCell[] } {
    checkPatternName(name);
    const defs = { ...this.patternDefs, [name]: clone(def) };
    const pattern = new CompiledPattern(name, defs, this.ctx);
    const patterns = new Map(this.patterns).set(name, pattern);
    const entry = this.compileWord({ ...word, pos: word.pos ?? pattern.pos ?? "word", pattern: name }, -1, patterns);
    return { pattern, cells: entry.paradigm };
  }

  /** Add a new pattern. No word uses it yet, so it can't cause collisions. */
  addPattern(name: string, def: PatternDef): void {
    checkPatternName(name);
    if (this.patterns.has(name)) throw new DictionaryError(`pattern "${name}" already exists`);
    this.commit(this.plan({ ...this.patternDefs, [name]: clone(def) }, [name]));
  }

  /** Collisions that replacing (or adding) a pattern would introduce. Changes nothing. */
  checkPattern(name: string, def: PatternDef): Collision[] {
    checkPatternName(name);
    return this.plan({ ...this.patternDefs, [name]: clone(def) }, [name]).collisions;
  }

  /**
   * Replace a pattern's definition. Every pattern extending it and every word using
   * any of them is regenerated; if any of them fails, nothing changes. Like addWord,
   * throws CollisionError if words would newly share forms, unless allowCollisions.
   */
  updatePattern(name: string, def: PatternDef, opts: { allowCollisions?: boolean } = {}): Collision[] {
    if (!this.patterns.has(name)) throw new DictionaryError(`no pattern "${name}"`);
    const plan = this.plan({ ...this.patternDefs, [name]: clone(def) }, [name]);
    if (plan.collisions.length && !opts.allowCollisions) throw new CollisionError(plan.collisions);
    this.commit(plan);
    return plan.collisions;
  }

  /** Rename a pattern, and update the words using it and the patterns extending it. */
  renamePattern(from: string, to: string): void {
    if (!this.patterns.has(from)) throw new DictionaryError(`no pattern "${from}"`);
    checkPatternName(to);
    if (from === to) return;
    if (this.patterns.has(to)) throw new DictionaryError(`pattern "${to}" already exists`);
    const defs: Record<string, PatternDef> = {};
    for (const [n, d] of Object.entries(this.patternDefs)) {
      defs[n === from ? to : n] = d.extends === from ? { ...d, extends: to } : d;
    }
    this.commit(this.plan(defs, [from, to], [from, to]));
  }

  /** Delete a pattern. Refused while words use it or other patterns extend it. */
  removePattern(name: string): void {
    if (!this.patterns.has(name)) throw new DictionaryError(`no pattern "${name}"`);
    const { words, extendedBy } = this.patternUsage(name);
    if (words) throw new DictionaryError(`pattern "${name}" is used by ${words} lexeme${words === 1 ? "" : "s"}`);
    if (extendedBy.length) throw new DictionaryError(`pattern "${name}" is extended by ${extendedBy.join(", ")}`);
    const { [name]: _gone, ...defs } = this.patternDefs;
    this.commit(this.plan(defs, [name]));
  }

  /**
   * Compile a new set of pattern definitions and regenerate every word they affect,
   * without touching the current state. `changed` names the patterns whose definition
   * changed; patterns extending them are recompiled too.
   */
  private plan(defs: Record<string, PatternDef>, changed: string[], rename?: [string, string]) {
    const affected = new Set<string>();
    for (const n of Object.keys(defs)) {
      const seen = new Set<string>();
      for (let cur: string | undefined = n; cur !== undefined && !seen.has(cur); cur = defs[cur]?.extends) {
        seen.add(cur);
        if (changed.includes(cur)) { affected.add(n); break; }
      }
    }
    const patterns = new Map<string, CompiledPattern>();
    for (const n of Object.keys(defs)) {
      const kept = !affected.has(n) && this.patterns.get(n);
      patterns.set(n, kept || new CompiledPattern(n, defs, this.ctx));
    }
    const entries = new Map<number, Entry>();
    for (const e of this.entries.values()) {
      const def = rename && e.def.pattern === rename[0] ? { ...e.def, pattern: rename[1] } : e.def;
      if (!affected.has(def.pattern) && !changed.includes(e.def.pattern)) { entries.set(e.id, e); continue; }
      try {
        entries.set(e.id, this.compileWord(def, e.id, patterns));
      } catch (err) {
        if (err instanceof DictionaryError) {
          const msg = err.message.startsWith(e.label) ? err.message : `${e.label}: ${err.message}`;
          throw new DictionaryError(`the change breaks a lexeme: ${msg}`);
        }
        throw err;
      }
    }
    return { defs, patterns, ...this.reindex(entries) };
  }

  /** Index a set of entries, and find the collisions they add: new ones, or ones with more words than before. */
  private reindex(entries: Map<number, Entry>) {
    this.complete(); // (entries left as they were are this lexicon's own, so they are finished too)
    const index = new Map<string, Occurrence[]>();
    const keys = new Map<number, string[]>();
    for (const e of entries.values()) {
      const mine = new Set<string>();
      for (const o of this.occurrences(e)) {
        const k = this.key(o.surface);
        mine.add(k);
        const list = index.get(k);
        if (list) list.push(o);
        else index.set(k, [o]);
      }
      keys.set(e.id, [...mine]);
    }
    const before = new Map(this.findCollisions().map((c) => [c.key, new Set(c.occurrences.map((o) => o.wordId)).size]));
    const collisions = collisionsIn(index).filter((c) => new Set(c.occurrences.map((o) => o.wordId)).size > (before.get(c.key) ?? 1));
    return { entries, index, keys, collisions };
  }

  // ---- other top-level fields (name, description, notes, …) ------------------------

  /** A top-level field that isn't part of the grammar or the words: name, description, your own notes. */
  getProperty(key: string): unknown {
    return clone(this.raw[key]);
  }

  /** Set (or with undefined, remove) such a field. The structural fields have their own methods. */
  setProperty(key: string, value: unknown): void {
    const structural = ["format_version", "orthography", "features", "paradigms", "intrinsic", "merge", "patterns", "words"];
    if (structural.includes(key)) throw new DictionaryError(`"${key}" can't be set this way`);
    if (value === undefined) delete this.raw[key];
    else this.raw[key] = clone(value);
    this.dirty = true;
  }

  // ---- orthography -------------------------------------------------------------

  /**
   * Replace the orthography: alphabet, stress, letter classes, spelling rules. Forms
   * don't change, but comparison keys can (case sensitivity), so the collision index
   * is rebuilt. Invalid definitions throw and change nothing.
   */
  setOrthography(def: OrthographyDef): void {
    const next = new Orthography(clone(def));
    const before = this.orthography;
    this.orthography = next;
    try {
      const { index, keys } = this.reindex(new Map(this.entries));
      this.index.clear();
      for (const [k, v] of index) this.index.set(k, v);
      for (const [id, k] of keys) this.entries.get(id)!.keys = k;
    } catch (e) {
      this.orthography = before;
      throw e;
    }
    this.raw.orthography = clone(def);
    this.dirty = true;
  }

  // ---- grammar (features, parts of speech) ------------------------------------

  /** Collisions that replacing the grammar with this file's would introduce. Changes nothing. */
  checkGrammar(file: DictionaryFile): Collision[] {
    return this.planGrammar(file).collisions;
  }

  /**
   * Replace features, paradigms, language merges, patterns and word definitions with
   * those of `file` (from toJSON(), changed by the functions in grammar.ts). The words
   * must be the current ones, in order: they keep their ids. Everything is checked
   * first; if anything fails, nothing changes. New collisions need allowCollisions.
   */
  replaceGrammar(file: DictionaryFile, opts: { allowCollisions?: boolean } = {}): Collision[] {
    const plan = this.planGrammar(file);
    if (plan.collisions.length && !opts.allowCollisions) throw new CollisionError(plan.collisions);
    const { patterns: defs, words: _w, ...rest } = plan.file;
    this.space = plan.ctx.space;
    this.ctx = plan.ctx;
    this.raw = { ...rest, orthography: this.raw.orthography };
    if (this.raw.orthography === undefined) delete this.raw.orthography;
    this.commit({ defs, patterns: plan.patterns, entries: plan.entries, index: plan.index, keys: plan.keys });
    return plan.collisions;
  }

  private planGrammar(next: DictionaryFile) {
    const file = clone(next);
    upgradeDictionary(file);
    if (!Array.isArray(file.words) || file.words.length !== this.entries.size) {
      throw new DictionaryError("the lexemes must be the current lexemes, in order (start from toJSON())");
    }
    const ctx = buildContext(file);
    const defs = file.patterns ?? {};
    const patterns = new Map<string, CompiledPattern>();
    for (const n of Object.keys(defs)) patterns.set(n, new CompiledPattern(n, defs, ctx));
    const ids = [...this.entries.keys()];
    const entries = new Map<number, Entry>();
    file.words.forEach((w, i) => {
      const id = ids[i]!;
      try {
        entries.set(id, this.compileWord(w, id, patterns));
      } catch (err) {
        if (err instanceof DictionaryError) {
          const label = this.entries.get(id)!.label;
          throw new DictionaryError(`the change breaks a lexeme: ${err.message.startsWith(label) ? err.message : `${label}: ${err.message}`}`);
        }
        throw err;
      }
    });
    return { file, ctx, patterns, ...this.reindex(entries) };
  }

  private commit(plan: { defs: Record<string, PatternDef>; patterns: Map<string, CompiledPattern>; entries: Map<number, Entry>; index: Map<string, Occurrence[]>; keys: Map<number, string[]> }): void {
    for (const k of Object.keys(this.patternDefs)) delete this.patternDefs[k];
    Object.assign(this.patternDefs, clone(plan.defs));
    this.patterns.clear();
    for (const [k, v] of plan.patterns) this.patterns.set(k, v);
    this.entries.clear();
    for (const [k, v] of plan.entries) this.entries.set(k, v);
    this.index.clear();
    for (const [k, v] of plan.index) this.index.set(k, v);
    for (const [id, k] of plan.keys) this.entries.get(id)!.keys = k;
    this.dirty = true;
  }

  // ---- analysis & saving ---------------------------------------------------

  analysis(pos?: string): WordAnalysis[] {
    this.complete();
    return [...this.entries.values()]
      .filter((e) => pos === undefined || e.def.pos === pos)
      .map((e) => ({
        word: this.view(e),
        pattern: e.pattern,
        merges: e.merges,
        overrides: e.overrides.map((o) => ({ spec: specToString(o.spec), value: o.value })),
        paradigm: e.paradigm,
      }));
  }

  toJSON(): DictionaryFile {
    const { format_version: _v, ...rest } = this.raw;
    return {
      format_version: FORMAT_VERSION,
      ...clone(rest),
      patterns: clone(this.patternDefs),
      words: [...this.entries.values()].map((e) => clone(e.def)),
    };
  }

  serialize(): string {
    return JSON.stringify(this.toJSON(), null, 2) + "\n";
  }

  /** Call after the data has been written somewhere. */
  markSaved(): void {
    this.dirty = false;
  }
}
