// JSON shapes of the dictionary file, plus the result types the library returns.

export const FORMAT_VERSION = 2;

/** A regex substitution. Uses JavaScript syntax: `$` for end, `$1` in replacements. */
export interface RuleObject {
  match: string;
  replace: string;
}

/**
 * A rule list for named forms and derived stems: tried in order, first
 * matching rule wins. A plain string means "append this suffix".
 */
export type RuleSpec = string | RuleObject | Array<string | RuleObject>;

/** feature -> (value -> value it borrows its form from). `null` cancels an inherited merge. */
export type MergeSpec = Record<string, Record<string, MergeTarget>>;

/** A merge limited to a context: `to` is used only in cells matching `when` (e.g. "case=gen"). */
export interface MergeCondition {
  to: string;
  when?: SpecInput;
}

/**
 * What a value merges into: a value (everywhere), a condition, or a list of
 * conditions (the first that matches the cell wins). null cancels an inherited merge.
 */
export type MergeTarget = string | null | MergeCondition | MergeCondition[];

/** "case=gen,dat|number=pl" or { case: ["gen", "dat"], number: "pl" } */
export type SpecInput = string | Record<string, string | string[]>;

export type AffixValue = string | string[];
export type OverrideValue = string | string[] | null;

export interface FeatureDef {
  values: string[];
  /** Only present in a form when this spec matches the features before it. */
  applies_when?: SpecInput;
  [extra: string]: unknown;
}

export interface SlotDef {
  /** Used by affix_overrides in patterns that extend this one. Defaults to the features joined by "+". */
  name?: string;
  features: string[];
  /** Keys are the slot's applicable feature values joined by "."; "*" is a fallback. */
  affix: Record<string, AffixValue>;
  position?: "prefix" | "suffix";
  [extra: string]: unknown;
}

export interface StemSelection {
  when: SpecInput;
  stem: string;
}

export interface PatternDef {
  pos?: string;
  extends?: string;
  description?: string;
  /** Simple style: form name -> rule list. A pattern has either forms or slots. */
  forms?: Record<string, RuleSpec>;
  /** Agglutinative style: affixes chosen by feature values, joined in order. */
  slots?: SlotDef[];
  /** In an extending pattern: slot name -> affix key -> new affix. */
  affix_overrides?: Record<string, Record<string, AffixValue>>;
  /** Named alternate stems derived from the base stem. */
  stems?: Record<string, RuleSpec>;
  /** First matching entry picks the stem; otherwise the base stem. */
  stem_selection?: StemSelection[];
  /** Applied after the form is assembled: every rule, in order, everywhere it matches. */
  phonology?: RuleObject[];
  /** Morpheme boundary visible to phonology rules, removed afterwards. Default "+" for slots, "" for forms. */
  boundary?: string;
  merge?: MergeSpec;
  /** Features of the paradigm this class doesn't inflect for: every value shares the first value's form. */
  uninflected?: string[];
  /** Default intrinsic values for the class's lexemes (e.g. { gender: "f" }). */
  intrinsic?: Record<string, string>;
  [extra: string]: unknown;
}

export interface WordDef {
  stem: string;
  pos: string;
  pattern: string;
  gloss?: string;
  /** Keys are specs ("case=nom|number=sg"); for forms-style patterns a bare form name also works. */
  overrides?: Record<string, OverrideValue>;
  /** Special merges for this lexeme, layered over its class's. */
  merge?: MergeSpec;
  /** Supplies or replaces named stems, e.g. { "oblique": "tel" }. */
  stems?: Record<string, string>;
  /** Values of its intrinsic features (e.g. { gender: "f" }); see DictionaryFile.intrinsic. */
  intrinsic?: Record<string, string>;
  /** A free-form note. */
  note?: string;
  [extra: string]: unknown;
}

export interface GraphemeDef {
  /**
   * Phonemic IPA, without slashes, e.g. "pːʲ". A vowel's leading consonants ("ʔhɑː")
   * belong to the onset. Empty for a silent letter (consonants only, e.g. Spanish h).
   */
  ipa: string;
  class: "consonant" | "vowel";
  /** Other columns of the alphabet table (e.g. "transcribe") are kept as they are. */
  [extra: string]: unknown;
}

/** A set of letters (graphemes). Every field given must match. */
export interface LetterSelector {
  class?: "consonant" | "vowel";
  /** Exactly these graphemes. */
  graphemes?: string[];
  /** Regular expression tested against the spelling, decomposed (base letter, then its marks): "\u0326" = has a comma below. */
  spelling?: string;
  /** Regular expression tested against the IPA, e.g. "^ʔ?h". */
  sound?: string;
}

/** A letter class name, a list of names (any of them), or a selector written in place. */
export type LetterRef = string | string[] | LetterSelector;

export type WordPosition = "initial" | "medial" | "final";

/**
 * One spelling rule: the `letters` it is about, and exactly one constraint. Each
 * occurrence of such a letter in a form is checked.
 */
export interface SpellingRule {
  letters: LetterRef;
  only?: WordPosition;
  never?: WordPosition;
  followed_by?: LetterRef;
  not_followed_by?: LetterRef;
  preceded_by?: LetterRef;
  not_preceded_by?: LetterRef;
  /** Shown instead of the generated description. */
  message?: string;
}

/** Where stress falls. "latin": disyllables on the first syllable, longer words on the penult if heavy, else the antepenult. */
export type StressRule = "none" | "initial" | "final" | "penult" | "latin";

export interface OrthographyDef {
  /** Letter sequences counted as one letter in statistics, e.g. ["ng", "ch"]. Graphemes count too. */
  multigraphs?: string[];
  case_sensitive?: boolean;
  /** The alphabet: grapheme -> pronunciation. Enables IPA transcription. */
  graphemes?: Record<string, GraphemeDef>;
  /** Default "none" (no stress marks). */
  stress?: StressRule;
  /** Named sets of letters for spelling rules. "letter", "consonant" and "vowel" always exist. */
  letter_classes?: Record<string, LetterSelector>;
  spelling_rules?: SpellingRule[];
  /** A combining mark that splits a would-be multi-letter grapheme ("aë" = a + e). Default U+0308 (diaeresis); "" for none. */
  hiatus_mark?: string;
}

export interface DictionaryFile {
  format_version?: number;
  orthography?: OrthographyDef;
  features?: Record<string, FeatureDef>;
  /** Part of speech -> ordered feature names. */
  paradigms?: Record<string, string[]>;
  /** Language-wide merges. */
  /** Part of speech -> features its lexemes have one value of, rather than inflect for (e.g. a noun's gender). */
  intrinsic?: Record<string, string[]>;
  /** Language-wide merges: read from older files only, and moved into the base classes on load. */
  merge?: MergeSpec;
  patterns: Record<string, PatternDef>;
  words: WordDef[];
  [extra: string]: unknown;
}

// ---- results --------------------------------------------------------------

export interface ParadigmCell {
  /** e.g. "number=du|case=gen|poss_person=none" */
  key: string;
  values: Readonly<Record<string, string>>;
  /** The cell whose form this one uses; equals key unless merged. */
  canonical: string;
  merged: boolean;
  forms: string[];
  status: "regular" | "override" | "missing";
}

export interface Occurrence {
  wordId: number;
  word: string;
  /** Canonical cell that produces the surface. */
  cell: string;
  surface: string;
  /** Other cells merged into this one. */
  alsoFills: string[];
}

export interface Collision {
  /** Normalised comparison key. */
  key: string;
  occurrences: Occurrence[];
}

export function describeCollision(c: Collision): string {
  const parts = c.occurrences.map((o) => `${o.word} [${o.cell}]`);
  return `'${c.occurrences[0]?.surface}': ${parts.join(", ")}`;
}

export interface CollisionGroup {
  /** The distinct words involved, e.g. ["mira (noun, "river")", "miras (noun, "salt")"]. */
  words: string[];
  collisions: Collision[];
}

/** Group collisions by the set of words involved, largest group first. */
export function groupCollisions(collisions: readonly Collision[]): CollisionGroup[] {
  const groups = new Map<string, CollisionGroup>();
  for (const c of collisions) {
    const words = [...new Set(c.occurrences.map((o) => o.word))].sort();
    const k = words.join("\u0000");
    const g = groups.get(k) ?? { words, collisions: [] };
    g.collisions.push(c);
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => b.collisions.length - a.collisions.length);
}

/** One line per group of words: how many forms they share, with a few examples. */
export function summarizeCollisions(collisions: readonly Collision[], examples = 5): string[] {
  return groupCollisions(collisions).map((g) => {
    const n = g.collisions.length;
    const shown = g.collisions.slice(0, examples).map((c) => `'${c.occurrences[0]?.surface}'`).join(", ");
    return `${g.words.join(" ↔ ")}: ${n} form${n === 1 ? "" : "s"} (${shown}${n > examples ? ", …" : ""})`;
  });
}

export class DictionaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DictionaryError";
  }
}

export class CollisionError extends DictionaryError {
  readonly collisions: Collision[];
  constructor(collisions: Collision[]) {
    super(
      "new lexeme collides with existing lexemes:\n" +
        (collisions.length <= 5
          ? collisions.map((c) => "  " + describeCollision(c))
          : summarizeCollisions(collisions).map((l) => "  " + l)
        ).join("\n"),
    );
    this.name = "CollisionError";
    this.collisions = collisions;
  }
}
