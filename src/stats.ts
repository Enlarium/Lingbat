// Distributional statistics about the dictionary as a word list (each entry
// counted once), not about how often words occur in real text.

import { cellKey, describeMerge, labelName, labelSpec } from "./features.ts";
import type { Lexicon, WordAnalysis } from "./lexicon.ts";
import { Stepwise, runAll, type Progress } from "./stepwise.ts";
import { DictionaryError } from "./types.ts";

export type StatSource = "stems" | "forms";
export const STAT_SOURCES: readonly StatSource[] = ["stems", "forms"];

/** [item, count, share] — most common first, ties alphabetical. */
export type Ranked = [string, number, number];

export interface LetterRow {
  letter: string;
  count: number;
  share: number;
  initial: number;
  final: number;
  /** >1: the letter starts words more often than its overall share predicts. */
  initial_bias: number | null;
  final_bias: number | null;
}

export interface SyncretismRow {
  /** "pattern · feature: a = b" */
  contrast: string;
  /** Words where the two values are identical in every context. */
  always: number;
  /** Words where they are identical in some contexts only. */
  partly: number;
  /** Words that have both values at all. */
  words: number;
}

export interface MergeRow {
  merge: string;
  words: number;
  by_level: { language: number; pattern: number; word: number };
}

export interface Statistics {
  source: StatSource;
  pos_filter: string | null;
  strings_analysed: number;
  total_letters: number;
  alphabet: string[];
  length: { mean: number | null; median: number | null; min: number | null; max: number | null; distribution: Record<number, number> };
  letters: LetterRow[];
  initial_letters: Ranked[];
  final_letters: Ranked[];
  bigrams: Ranked[];
  distinct_bigrams: number;
  unused_bigrams: { count: number; of_possible: number };
  endings: Record<"1" | "2" | "3", Ranked[]>;
  letter_by_position: Record<string, Ranked[]>;
  lexicon: LexiconStatistics;
}

export interface LexiconStatistics {
  words: number;
  cells: number;
  distinct_cells: number;
  distinct_forms: number;
  ambiguous_forms: number;
  ambiguous_share: number;
  mean_forms_per_word: number | null;
  parts_of_speech: Ranked[];
  patterns: Ranked[];
  irregularity_by_pattern: Record<string, { words: number; with_overrides: number; with_own_merges: number; with_own_stems: number; share: number }>;
  most_overridden: Ranked[];
  missing_forms: Ranked[];
  merges: MergeRow[];
  syncretism: SyncretismRow[];
}

const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

class Counter extends Map<string, number> {
  inc(k: string, n = 1): void {
    this.set(k, (this.get(k) ?? 0) + n);
  }
  total(): number {
    let t = 0;
    for (const v of this.values()) t += v;
    return t;
  }
}

function ranked(c: Counter, top?: number): Ranked[] {
  const total = c.total();
  const rows = [...c].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return (top === undefined ? rows : rows.slice(0, top)).map(([k, n]) => [k, n, total ? round(n / total) : 0]);
}

export interface StatisticsOptions {
  source?: StatSource;
  pos?: string;
  top?: number;
}

export function statistics(lex: Lexicon, opts: StatisticsOptions = {}): Statistics {
  return runAll(statisticsSteps(lex, opts));
}

/** statistics() a little at a time (see Stepwise); stopped with an error if the language changes meanwhile. */
export function statisticsStepwise(lex: Lexicon, opts: StatisticsOptions = {}): Stepwise<Statistics> {
  const at = lex.revision;
  return new Stepwise(statisticsSteps(lex, opts), () => lex.revision !== at);
}

function* statisticsSteps(lex: Lexicon, opts: StatisticsOptions): Generator<Progress, Statistics> {
  const source = opts.source ?? "stems";
  if (!STAT_SOURCES.includes(source)) throw new DictionaryError(`source must be one of ${STAT_SOURCES.join(", ")}`);
  const top = opts.top;
  while (lex.pendingForms) { lex.workOnForms(25); yield { done: 0, total: 0 }; }
  const words = lex.analysis(opts.pos);
  // Progress counts each lexeme twice: once for the letters, once for the structure.
  const total = 2 * words.length;

  let strings: string[];
  if (source === "stems") {
    strings = words.map((w) => w.word.stem);
  } else {
    const keys = new Set<string>();
    for (let i = 0; i < words.length; i++) {
      for (const c of words[i]!.paradigm) if (!c.merged) for (const f of c.forms) keys.add(lex.key(f));
      if (i % 50 === 49) yield { done: Math.floor(i / 4), total };
    }
    strings = [...keys].sort();
  }

  const letters = new Counter(), initial = new Counter(), final = new Counter(), bigrams = new Counter();
  const lengths = new Map<number, number>();
  const endings = { "1": new Counter(), "2": new Counter(), "3": new Counter() };
  const positional = new Map<number, Counter>();
  let read = 0;
  for (const s of strings) {
    // (With forms as the source, the first quarter went on collecting them.)
    if (++read % 200 === 0) yield { done: Math.floor(words.length * (source === "stems" ? read / strings.length : 0.25 + (0.75 * read) / strings.length)), total };
    const ls = lex.orthography.letters(s);
    if (!ls.length) continue;
    lengths.set(ls.length, (lengths.get(ls.length) ?? 0) + 1);
    ls.forEach((l, i) => {
      letters.inc(l);
      if (!positional.has(i + 1)) positional.set(i + 1, new Counter());
      positional.get(i + 1)!.inc(l);
      if (i > 0) bigrams.inc(ls[i - 1]! + l);
    });
    initial.inc(ls[0]!);
    final.inc(ls[ls.length - 1]!);
    for (const n of [1, 2, 3] as const) {
      if (ls.length > n) endings[String(n) as "1" | "2" | "3"].inc(ls.slice(-n).join(""));
    }
  }

  const n = [...lengths.values()].reduce((a, b) => a + b, 0);
  const totalLetters = letters.total();
  const letterRows: LetterRow[] = ranked(letters).map(([letter, count, share]) => ({
    letter, count, share,
    initial: initial.get(letter) ?? 0,
    final: final.get(letter) ?? 0,
    initial_bias: share ? round((initial.get(letter) ?? 0) / n / share, 2) : null,
    final_bias: share ? round((final.get(letter) ?? 0) / n / share, 2) : null,
  }));

  const sortedLengths = [...lengths].sort((a, b) => a[0] - b[0]);
  const flat = sortedLengths.flatMap(([len, count]) => Array<number>(count).fill(len));
  const median = !flat.length ? null
    : flat.length % 2 ? flat[(flat.length - 1) / 2]!
    : (flat[flat.length / 2 - 1]! + flat[flat.length / 2]!) / 2;

  const alphabet = [...letters.keys()].sort(new Intl.Collator("und").compare);
  return {
    source,
    pos_filter: opts.pos ?? null,
    strings_analysed: n,
    total_letters: totalLetters,
    alphabet,
    length: {
      mean: n ? round(totalLetters / n, 2) : null,
      median,
      min: flat[0] ?? null,
      max: flat[flat.length - 1] ?? null,
      distribution: Object.fromEntries(sortedLengths),
    },
    letters: letterRows,
    initial_letters: ranked(initial, top),
    final_letters: ranked(final, top),
    bigrams: ranked(bigrams, top),
    distinct_bigrams: bigrams.size,
    unused_bigrams: { count: alphabet.length ** 2 - bigrams.size, of_possible: alphabet.length ** 2 },
    endings: { "1": ranked(endings["1"], top), "2": ranked(endings["2"], top), "3": ranked(endings["3"], top) },
    letter_by_position: Object.fromEntries(
      [...positional].sort((a, b) => a[0] - b[0]).slice(0, 8).map(([i, c]) => [String(i), ranked(c, 3)]),
    ),
    lexicon: yield* lexiconSteps(lex, words, top, total),
  };
}

function* lexiconSteps(lex: Lexicon, words: readonly WordAnalysis[], top: number | undefined, total: number): Generator<Progress, LexiconStatistics> {
  const posC = new Counter(), patternC = new Counter(), overrideC = new Counter(), missingC = new Counter();
  const irregular: LexiconStatistics["irregularity_by_pattern"] = {};
  const merges = new Map<string, MergeRow>();
  const sync = new Map<string, SyncretismRow>();
  const index = new Map<string, Set<number>>();
  let cells = 0, distinctCells = 0, formsTotal = 0;

  let counted = 0;
  for (const w of words) {
    if (++counted % 25 === 0) yield { done: words.length + counted, total };
    const { word, pattern, paradigm } = w;
    posC.inc(word.pos);
    patternC.inc(pattern.name);
    const irr = (irregular[pattern.name] ??= { words: 0, with_overrides: 0, with_own_merges: 0, with_own_stems: 0, share: 0 });
    irr.words++;
    if (w.overrides.length) irr.with_overrides++;
    if (word.def.merge && Object.keys(word.def.merge).length) irr.with_own_merges++;
    if (word.def.stems && Object.keys(word.def.stems).length) irr.with_own_stems++;
    for (const o of w.overrides) (o.value === null ? missingC : overrideC).inc(`${pattern.name}: ${o.spec}`);

    // Merges that actually affect this word.
    for (const [f, table] of w.merges) {
      if (!pattern.order.includes(f)) continue;
      for (const [from, rule] of table) {
        for (const option of rule.options) {
          const k = `${f}: ${describeMerge(from, option)}`;
          const row = merges.get(k) ?? { merge: k, words: 0, by_level: { language: 0, pattern: 0, word: 0 } };
          row.words++;
          row.by_level[rule.level]++;
          merges.set(k, row);
        }
      }
    }

    // Cells, forms, cross-word ambiguity.
    const surfaces = new Set<string>();
    for (const c of paradigm) {
      cells++;
      if (c.merged) continue;
      distinctCells++;
      if (c.status === "missing" && !w.overrides.some((o) => o.value === null)) missingC.inc(`${pattern.name}: ${c.key} (no rule)`);
      for (const f of c.forms) {
        const k = lex.key(f);
        surfaces.add(k);
        const ids = index.get(k) ?? new Set<number>();
        ids.add(word.id);
        index.set(k, ids);
      }
    }
    formsTotal += surfaces.size;

    // Accidental syncretism: cells that differ in exactly one feature and share a form.
    const byKey = new Map(paradigm.map((c) => [c.key, c]));
    const tally = new Map<string, { pairs: number; equal: number }>();
    for (const c of paradigm) {
      if (c.merged || !c.forms.length) continue;
      const mine = new Set(c.forms.map((f) => lex.key(f)));
      for (const f of pattern.order) {
        const a = c.values[f];
        if (a === undefined) continue;
        const vals = pattern.space.get(f).values;
        for (const b of vals.slice(vals.indexOf(a) + 1)) {
          const other = byKey.get(cellKey(pattern.order, { ...c.values, [f]: b }));
          if (!other || other.merged || !other.forms.length) continue;
          const k = `${pattern.name} · ${f}: ${a} = ${b}`;
          const t = tally.get(k) ?? { pairs: 0, equal: 0 };
          t.pairs++;
          if (other.forms.some((x) => mine.has(lex.key(x)))) t.equal++;
          tally.set(k, t);
        }
      }
    }
    for (const [k, t] of tally) {
      const row = sync.get(k) ?? { contrast: k, always: 0, partly: 0, words: 0 };
      row.words++;
      if (t.equal === t.pairs) row.always++;
      else if (t.equal > 0) row.partly++;
      sync.set(k, row);
    }
  }

  for (const r of Object.values(irregular)) r.share = round(r.with_overrides / r.words);
  const ambiguous = [...index.values()].filter((s) => s.size > 1).length;
  const syncRows = [...sync.values()]
    .filter((r) => r.always + r.partly > 0)
    .sort((a, b) => b.always + b.partly - (a.always + a.partly) || b.always - a.always || (a.contrast < b.contrast ? -1 : 1));

  return {
    words: words.length,
    cells,
    distinct_cells: distinctCells,
    distinct_forms: index.size,
    ambiguous_forms: ambiguous,
    ambiguous_share: index.size ? round(ambiguous / index.size) : 0,
    mean_forms_per_word: words.length ? round(formsTotal / words.length, 2) : null,
    parts_of_speech: ranked(posC),
    patterns: ranked(patternC),
    irregularity_by_pattern: irregular,
    most_overridden: ranked(overrideC, top),
    missing_forms: ranked(missingC, top),
    merges: [...merges.values()].sort((a, b) => b.words - a.words || (a.merge < b.merge ? -1 : 1)),
    syncretism: top === undefined ? syncRows : syncRows.slice(0, top),
  };
}

// ---- text report -------------------------------------------------------------

const pct = (x: number, d = 0) => `${(x * 100).toFixed(d)}%`;

/** `labels`: write categories for people ("number sg, case nom") rather than as typed ("number=sg|case=nom"). */
export function formatStatistics(s: Statistics, opts: { labels?: boolean } = {}): string {
  /** "class: spec" or "class: spec (no rule)". */
  const classSpec = (k: string) => (opts.labels
    ? k.replace(/^(.*): (\S+)( \(no rule\))?$/, (_, cls: string, spec: string, note = "") => `${cls}: ${labelSpec(spec)}${note}`)
    : k);
  const relabel = (rows: Ranked[]): Ranked[] => rows.map(([k, n, share]) => [classSpec(k), n, share]);
  /** "feature: du → pl when case=gen". */
  const merge = (k: string) => (opts.labels
    ? k.replace(/^(\S+): (\S+) → (\S+?)(?: when (\S+))?$/, (_, f: string, from: string, to: string, when?: string) =>
        `${labelName(f)}: ${labelName(from)} → ${labelName(to)}${when ? ` when ${labelSpec(when)}` : ""}`)
    : k);
  /** "class · feature: a = b". */
  const contrast = (k: string) => (opts.labels
    ? k.replace(/ · (\S+): (\S+) = (\S+)$/, (_, f: string, a: string, b: string) => ` · ${labelName(f)}: ${labelName(a)} = ${labelName(b)}`)
    : k);
  const out: string[] = [];
  const add = (line = "") => out.push(line);
  add(`=== Dictionary statistics (${s.source}${s.pos_filter ? `, ${s.pos_filter} only` : ""}) ===`);
  if (!s.strings_analysed) {
    add("No lexemes to analyse.");
    return out.join("\n");
  }
  add(`${s.strings_analysed} strings, ${s.total_letters} letters, alphabet of ${s.alphabet.length}: ${s.alphabet.join(" ")}`);
  const L = s.length;
  add(`Length: mean ${L.mean}, median ${L.median}, range ${L.min}–${L.max}`);
  const peak = Math.max(...Object.values(L.distribution));
  for (const [len, n] of Object.entries(L.distribution)) {
    add(`  ${len.padStart(3)} | ${"█".repeat(Math.max(1, Math.round((n / peak) * 30)))} ${n}`);
  }

  add();
  add("Letter frequency (bias >1 = letter favours that end of the word)");
  add(`  ${"".padEnd(4)}${"share".padStart(6)}  ${"".padEnd(30)} ${"count".padStart(6)} ${"init".padStart(5)} ${"final".padStart(5)} ${"i-bias".padStart(6)} ${"f-bias".padStart(6)}`);
  const topShare = s.letters[0]?.share ?? 1;
  for (const r of s.letters) {
    const bar = "█".repeat(Math.max(1, Math.round((r.share / topShare) * 30)));
    add(`  ${r.letter.padEnd(4)}${pct(r.share, 1).padStart(6)}  ${bar.padEnd(30)} ${String(r.count).padStart(6)} ${String(r.initial).padStart(5)} ${String(r.final).padStart(5)} ${String(r.initial_bias).padStart(6)} ${String(r.final_bias).padStart(6)}`);
  }

  const list = (title: string, rows: Ranked[], showPct = true) => {
    if (!rows.length) return;
    add();
    add(title);
    add("  " + rows.map(([k, n, sh]) => `${k} ${n}${showPct ? ` (${pct(sh)})` : ""}`).join("   "));
  };
  list("Initial letters", s.initial_letters);
  list("Final letters", s.final_letters);
  list(`Bigrams (${s.distinct_bigrams} distinct; ${s.unused_bigrams.count} of ${s.unused_bigrams.of_possible} possible pairs never occur)`, s.bigrams);
  for (const n of ["1", "2", "3"] as const) list(`Last ${n} letter${n === "1" ? "" : "s"}`, s.endings[n]);
  add();
  add("Most common letters by position");
  for (const [i, rows] of Object.entries(s.letter_by_position)) {
    add(`  ${i.padStart(2)}: ` + rows.map(([k, , sh]) => `${k} ${pct(sh)}`).join("  "));
  }

  const x = s.lexicon;
  add();
  add("=== Lexicon structure ===");
  add(`${x.words} lexemes, ${x.cells} cells (${x.distinct_cells} after merges), ${x.distinct_forms} distinct forms (${x.mean_forms_per_word} per lexeme)`);
  add(`${x.ambiguous_forms} forms (${pct(x.ambiguous_share, 1)}) belong to more than one lexeme`);
  list("Parts of speech", x.parts_of_speech);
  list("Patterns", x.patterns);
  add();
  add("Irregularity by inflection class (lexemes with overrides / own merges / own stems)");
  for (const [name, r] of Object.entries(x.irregularity_by_pattern)) {
    add(`  ${name}: ${r.words} lexeme${r.words === 1 ? "" : "s"} — overrides ${r.with_overrides} (${pct(r.share)}), merges ${r.with_own_merges}, stems ${r.with_own_stems}`);
  }
  list("Most overridden", relabel(x.most_overridden), false);
  list("Missing forms", relabel(x.missing_forms), false);
  if (x.merges.length) {
    add();
    add("Merges in effect (lexemes: set by language / class / lexeme)");
    for (const m of x.merges) add(`  ${merge(m.merge)}  ${m.words}: ${m.by_level.language} / ${m.by_level.pattern} / ${m.by_level.word}`);
  }
  if (x.syncretism.length) {
    add();
    add("Accidental syncretism: forms differing in one feature that coincide (always / in some contexts / of lexemes)");
    for (const r of x.syncretism) add(`  ${contrast(r.contrast)}  ${r.always} / ${r.partly} / ${r.words}`);
  }
  return out.join("\n");
}
