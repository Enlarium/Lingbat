// Comparison keys, letter segmentation and IPA transcription.

import { SpellingRules, type SpellingProblem, type Token } from "./spelling.ts";
import { DictionaryError, type GraphemeDef, type OrthographyDef, type StressRule } from "./types.ts";

export type { SpellingProblem } from "./spelling.ts";

const LETTER = /\p{L}/u;
const MARK = /\p{M}/u;
const DIAERESIS = "\u0308";
/** Stands where the hiatus mark was: a grapheme can't be matched across it. */
const BREAK = "\u0001";
const STRESS_RULES: readonly StressRule[] = ["none", "initial", "final", "penult", "latin"];
const NO_PROBLEMS: readonly SpellingProblem[] = Object.freeze([]);
/** Most forms whose spelling check is remembered (about 50 MB at most); then it starts again. */
const CHECK_CACHE_SIZE = 500_000;
/** IPA vowel letters, for splitting a vowel grapheme's leading consonants (ʔh in "ʔhɑː") into the onset. */
const IPA_VOWEL = /[aeiouyæɑɐɒɔəɘɛɜɞɤɨɪɯɵøœɶʉʊʏ]/u;

/** One sound unit of a word: a consonant or a vowel nucleus. */
interface Segment {
  ipa: string;
  vowel: boolean;
  /** Vowels: 2 for long vowels and diphthongs. Consonants: 2 for geminates. */
  length: 1 | 2;
}

export interface Transcription {
  /** Phonemic transcription, e.g. "/ˈse.lɪ/". Letters outside the alphabet appear as ⟨x⟩. */
  ipa: string;
  /** Letters (or letter sequences) that are not in the alphabet. */
  unknown: string[];
  syllables: number;
}

export class Orthography {
  readonly caseSensitive: boolean;
  readonly stress: StressRule;
  readonly spelling: SpellingRules;
  private readonly hiatusMark: string;
  private readonly multigraphs: string[][];
  /** key(graph) -> definition, plus graphs as code-point arrays, longest first. */
  private readonly graphemes = new Map<string, GraphemeDef>();
  private readonly graphList: string[][];
  /** graphList and multigraphs by their first character, for quick matching. */
  private readonly graphsByFirst = new Map<string, string[][]>();
  private readonly multiByFirst = new Map<string, string[][]>();
  private readonly hiatusPattern: RegExp | null;

  constructor(def: OrthographyDef = {}) {
    if (typeof def !== "object" || def === null) throw new DictionaryError("'orthography' must be an object");
    this.caseSensitive = def.case_sensitive ?? false;
    const list = def.multigraphs ?? [];
    if (!Array.isArray(list) || !list.every((m) => typeof m === "string" && m.length > 0)) {
      throw new DictionaryError("orthography.multigraphs must be a list of non-empty strings");
    }
    this.stress = def.stress ?? "none";
    if (!STRESS_RULES.includes(this.stress)) {
      throw new DictionaryError(`orthography.stress must be one of ${STRESS_RULES.join(", ")}`);
    }
    const graphemes = def.graphemes ?? {};
    if (typeof graphemes !== "object" || graphemes === null || Array.isArray(graphemes)) {
      throw new DictionaryError("orthography.graphemes must be an object");
    }
    for (const [graph, g] of Object.entries(graphemes)) {
      const where = `orthography.graphemes "${graph}"`;
      if (!graph) throw new DictionaryError("orthography.graphemes: empty grapheme");
      if (!g || typeof g.ipa !== "string") throw new DictionaryError(`${where}: 'ipa' must be a string`);
      if (!g.ipa && g.class !== "consonant") throw new DictionaryError(`${where}: only a consonant can be silent (empty pronunciation)`);
      if (g.class !== "consonant" && g.class !== "vowel") throw new DictionaryError(`${where}: 'class' must be "consonant" or "vowel"`);
      const k = this.key(graph);
      const prev = this.graphemes.get(k);
      if (prev && (prev.ipa !== g.ipa || prev.class !== g.class)) throw new DictionaryError(`${where}: defined twice (letter case is ignored)`);
      this.graphemes.set(k, { ...g, ipa: g.ipa.normalize("NFC") });
    }
    this.graphList = [...this.graphemes.keys()].map((g) => Array.from(g)).sort((a, b) => b.length - a.length);
    for (const g of this.graphList) {
      const list = this.graphsByFirst.get(g[0]!);
      if (list) list.push(g);
      else this.graphsByFirst.set(g[0]!, [g]);
    }
    this.spelling = new SpellingRules(def.letter_classes, def.spelling_rules);
    this.hiatusMark = def.hiatus_mark ?? DIAERESIS;
    if (typeof this.hiatusMark !== "string" || Array.from(this.hiatusMark.normalize("NFD")).length > 1 || (this.hiatusMark && !MARK.test(this.hiatusMark))) {
      throw new DictionaryError("orthography.hiatus_mark must be one combining mark, or empty");
    }
    this.hiatusPattern = this.hiatusMark ? new RegExp(`(\\p{L})((?:(?!${this.hiatusMark})\\p{M})*)${this.hiatusMark}`, "gu") : null;
    // Multi-character graphemes also count as one letter. Longest first so "tsh" wins over "ts".
    const multi = [...list, ...[...this.graphemes.keys()].filter((g) => Array.from(g).length > 1)];
    this.multigraphs = [...new Set(multi.map((m) => this.key(m)))]
      .map((m) => Array.from(m))
      .sort((a, b) => b.length - a.length);
    for (const m of this.multigraphs) {
      const list = this.multiByFirst.get(m[0]!);
      if (list) list.push(m);
      else this.multiByFirst.set(m[0]!, [m]);
    }
  }

  /** Normalised form used for all comparisons: NFC, lower-cased unless case-sensitive. */
  key(s: string): string {
    const n = s.normalize("NFC");
    return this.caseSensitive ? n : n.toLowerCase();
  }

  /** True when an alphabet is defined, so transcribe() can work. */
  get hasAlphabet(): boolean {
    return this.graphemes.size > 0;
  }

  /**
   * Split into letters: multigraphs first, then a letter plus any combining
   * marks after it. Non-letters (hyphens, apostrophes, spaces) are dropped
   * unless they are part of a multigraph.
   */
  letters(s: string): string[] {
    const chars = Array.from(this.key(s));
    const out: string[] = [];
    let i = 0;
    outer: while (i < chars.length) {
      for (const m of this.multiByFirst.get(chars[i]!) ?? []) {
        if (m.every((ch, j) => chars[i + j] === ch) && !MARK.test(chars[i + m.length] ?? "")) {
          out.push(m.join(""));
          i += m.length;
          continue outer;
        }
      }
      const ch = chars[i]!;
      i++;
      if (!LETTER.test(ch)) continue;
      let unit = ch;
      while (i < chars.length && MARK.test(chars[i]!)) unit += chars[i++];
      out.push(unit);
    }
    return out;
  }

  /**
   * Phonemic IPA for a written form: graphemes are matched longest first (a match may
   * not leave a combining mark behind), then the word is syllabified and stressed.
   * Syllables: a single consonant between vowels starts the next syllable, the rest
   * of a cluster closes the previous one; a geminate also closes the previous one
   * (it adds a mora there). Weight: short vowel 1 mora, long vowel or diphthong 2,
   * each coda consonant 1; two or more is heavy.
   */
  transcribe(written: string): Transcription {
    const tokens = this.tokens(written);
    const segs = tokens.flatMap((t): Array<Segment | { unknown: string }> => ("def" in t ? this.segments(t.def) : [{ unknown: t.unknown }]));
    const unknown = [...new Set(tokens.flatMap((t) => ("unknown" in t ? [t.unknown] : [])))];
    return { ...this.render(segs), unknown };
  }

  /**
   * Split a written form into graphemes, longest first; a match may not leave a
   * combining mark behind. Letters outside the alphabet become { unknown }.
   * Non-letters (hyphens, spaces) are skipped.
   */
  private tokens(written: string): Token[] {
    // The hiatus mark (by default a diaeresis) splits a would-be diphthong: "aë" is a + e, not ae.
    const key = this.key(written);
    const prepared = this.hiatusPattern && key.normalize("NFD").includes(this.hiatusMark)
      ? key.normalize("NFD").replace(this.hiatusPattern, `${BREAK}$1$2`).normalize("NFC")
      : key;
    const chars = Array.from(prepared);
    const out: Token[] = [];
    let i = 0;
    outer: while (i < chars.length) {
      if (chars[i] === BREAK) { i++; continue; }
      for (const g of this.graphsByFirst.get(chars[i]!) ?? []) {
        if (g.every((ch, j) => chars[i + j] === ch) && !MARK.test(chars[i + g.length] ?? "")) {
          const graph = g.join("");
          out.push({ graph, def: this.graphemes.get(graph)! });
          i += g.length;
          continue outer;
        }
      }
      let unit = chars[i++]!;
      while (i < chars.length && MARK.test(chars[i]!)) unit += chars[i++];
      if (LETTER.test(unit)) out.push({ unknown: unit });
    }
    return out;
  }

  /**
   * Spelling problems in a written form: letters outside the alphabet, and broken
   * spelling rules. Empty when there is no alphabet. Results are remembered per form
   * (an orthography never changes: a new alphabet or new rules make a new one), so
   * checking every form again after an edit is mostly lookups. Don't change them.
   */
  check(written: string): readonly SpellingProblem[] {
    if (!this.hasAlphabet) return NO_PROBLEMS;
    let found = this.checked.get(written);
    if (!found) {
      const problems = this.spelling.check(this.tokens(written));
      found = problems.length ? Object.freeze(problems) : NO_PROBLEMS;
      if (this.checked.size >= CHECK_CACHE_SIZE) this.checked.clear();
      this.checked.set(written, found);
    }
    return found;
  }

  private readonly checked = new Map<string, readonly SpellingProblem[]>();

  /** The alphabet's graphemes and their definitions. */
  get alphabet(): ReadonlyMap<string, GraphemeDef> {
    return this.graphemes;
  }

  private segments(g: GraphemeDef): Segment[] {
    const long = (s: string): 1 | 2 => (s.includes("ː") || s.includes("̯") ? 2 : 1);
    if (g.class === "consonant") return g.ipa ? [{ ipa: g.ipa, vowel: false, length: long(g.ipa) }] : []; // a silent letter adds no sound
    const at = g.ipa.search(IPA_VOWEL);
    const onset = at > 0 ? g.ipa.slice(0, at) : "";
    const nucleus = at > 0 ? g.ipa.slice(at) : g.ipa;
    return [
      ...(onset ? [{ ipa: onset, vowel: false, length: 1 as const }] : []),
      { ipa: nucleus, vowel: true, length: long(nucleus) },
    ];
  }

  private render(segs: Array<Segment | { unknown: string }>): { ipa: string; syllables: number } {
    const text = (s: Segment | { unknown: string }) => ("unknown" in s ? `⟨${s.unknown}⟩` : s.ipa);
    const nuclei = segs.flatMap((s, i) => ("vowel" in s && s.vowel ? [i] : []));
    if (!nuclei.length) return { ipa: `/${segs.map(text).join("")}/`, syllables: 0 };

    // Syllable boundaries: index of the first segment of each syllable after the first.
    const starts: number[] = [0];
    const extraMora = new Array<number>(nuclei.length).fill(0);
    for (let n = 0; n + 1 < nuclei.length; n++) {
      const from = nuclei[n]! + 1;
      const to = nuclei[n + 1]!;            // consonants are segs[from .. to-1]
      if (to === from) { starts.push(to); continue; }
      const onset = segs[to - 1]!;
      starts.push(to - 1);
      if ("length" in onset && onset.length === 2) extraMora[n] = 1; // a geminate also closes this syllable
    }
    const sylls = starts.map((s, n) => segs.slice(s, starts[n + 1] ?? segs.length));
    const weight = sylls.map((syl, n) => {
      const nuc = segs[nuclei[n]!] as Segment;
      const coda = syl.slice(syl.indexOf(nuc) + 1).length;
      return nuc.length + coda + extraMora[n]!;
    });

    const count = sylls.length;
    let stressed = -1;
    if (count > 1) {
      switch (this.stress) {
        case "initial": stressed = 0; break;
        case "final": stressed = count - 1; break;
        case "penult": stressed = count - 2; break;
        case "latin": stressed = count === 2 ? 0 : weight[count - 2]! >= 2 ? count - 2 : count - 3; break;
        default: stressed = -1;
      }
    }
    const parts = sylls.map((syl) => syl.map(text).join(""));
    let ipa = "";
    parts.forEach((p, n) => {
      ipa += n === stressed ? "ˈ" : n > 0 ? "." : "";
      ipa += p;
    });
    return { ipa: `/${ipa}/`, syllables: count };
  }
}
