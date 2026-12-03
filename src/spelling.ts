// Spelling rules: letter classes (named sets of graphemes) and constraints on where
// their members may appear. Everything language-specific lives in the dictionary
// file (orthography.letter_classes, orthography.spelling_rules); this module only
// knows the generic kinds of constraint. Browser-safe: no Node imports.

import {
  DictionaryError,
  type GraphemeDef, type LetterRef, type LetterSelector, type SpellingRule, type WordPosition,
} from "./types.ts";

export const BUILT_IN_CLASSES = ["letter", "consonant", "vowel"] as const;
export const POSITIONS: readonly WordPosition[] = ["initial", "medial", "final"];
export const CONSTRAINTS = ["only", "never", "followed_by", "not_followed_by", "preceded_by", "not_preceded_by"] as const;
export type Constraint = (typeof CONSTRAINTS)[number];

/** A grapheme as it appears in a form: its spelling and definition, or a letter outside the alphabet. */
export type Token = { graph: string; def: GraphemeDef } | { unknown: string };

export interface SpellingProblem {
  /** Index into spelling_rules, or "alphabet" for a letter outside the alphabet. */
  rule: number | "alphabet";
  /** The grapheme at fault. */
  letter: string;
  message: string;
}

type Matcher = (graph: string, def: GraphemeDef) => boolean;

interface CompiledRule {
  letters: Matcher;
  constraint: Constraint;
  position?: WordPosition;
  other?: Matcher;
  /** "(weak consonant) must be followed by a vowel": the text after ⟨letter⟩. */
  text: string;
}

const article = (name: string) => (/^[aeiou]/i.test(name) ? `an ${name}` : `a ${name}`);

function compileSelector(sel: LetterSelector, where: string): Matcher {
  if (!sel || typeof sel !== "object" || Array.isArray(sel)) throw new DictionaryError(`${where}: must be an object`);
  const known = ["class", "graphemes", "spelling", "sound"];
  const extra = Object.keys(sel).filter((k) => !known.includes(k));
  if (extra.length) throw new DictionaryError(`${where}: unknown field ${extra.map((k) => `"${k}"`).join(", ")} (use ${known.join(", ")})`);
  if (sel.class !== undefined && sel.class !== "consonant" && sel.class !== "vowel") throw new DictionaryError(`${where}: 'class' must be "consonant" or "vowel"`);
  if (sel.graphemes !== undefined && (!Array.isArray(sel.graphemes) || !sel.graphemes.every((g) => typeof g === "string" && g))) {
    throw new DictionaryError(`${where}: 'graphemes' must be a list of letters`);
  }
  const regex = (k: "spelling" | "sound") => {
    const v = sel[k];
    if (v === undefined) return undefined;
    try {
      return new RegExp(v, "u");
    } catch (e) {
      throw new DictionaryError(`${where}: '${k}' is not a valid regular expression: ${(e as Error).message}`);
    }
  };
  const spelling = regex("spelling");
  const sound = regex("sound");
  const list = sel.graphemes && new Set(sel.graphemes.map((g) => g.normalize("NFC").toLowerCase()));
  return (graph, def) =>
    (sel.class === undefined || def.class === sel.class) &&
    (!list || list.has(graph)) &&
    (!spelling || spelling.test(graph.normalize("NFD"))) &&
    (!sound || sound.test(def.ipa));
}

/**
 * Compile letter classes and rules; throws DictionaryError on mistakes (unknown
 * class names, bad regular expressions, a rule with no or several constraints).
 */
export class SpellingRules {
  private readonly classes = new Map<string, Matcher>();
  private readonly rules: CompiledRule[] = [];

  constructor(classes: Record<string, LetterSelector> = {}, rules: SpellingRule[] = []) {
    this.classes.set("letter", () => true);
    this.classes.set("consonant", (_g, d) => d.class === "consonant");
    this.classes.set("vowel", (_g, d) => d.class === "vowel");
    if (typeof classes !== "object" || classes === null || Array.isArray(classes)) throw new DictionaryError("orthography.letter_classes must be an object");
    for (const [name, sel] of Object.entries(classes)) {
      if (!name.trim()) throw new DictionaryError("orthography.letter_classes: empty class name");
      if ((BUILT_IN_CLASSES as readonly string[]).includes(name)) throw new DictionaryError(`orthography.letter_classes: "${name}" is built in`);
      this.classes.set(name, compileSelector(sel, `letter class "${name}"`));
    }
    if (!Array.isArray(rules)) throw new DictionaryError("orthography.spelling_rules must be a list");
    rules.forEach((r, i) => this.rules.push(this.compileRule(r, `spelling rule ${i + 1}`)));
  }

  /** Names of the letter classes, built-in ones first. */
  get classNames(): string[] {
    return [...this.classes.keys()];
  }

  get size(): number {
    return this.rules.length;
  }

  /** Each rule's description, as used in messages after ⟨letter⟩ ("(weak consonant) must be followed by a vowel"). */
  get descriptions(): string[] {
    return this.rules.map((r) => r.text);
  }

  private ref(ref: LetterRef, where: string): { match: Matcher; label: string; name?: string } {
    if (typeof ref === "string") {
      const m = this.classes.get(ref);
      if (!m) throw new DictionaryError(`${where}: no letter class "${ref}"`);
      return { match: m, label: ref === "letter" ? "a letter" : article(ref), name: ref };
    }
    if (Array.isArray(ref)) {
      if (!ref.length) throw new DictionaryError(`${where}: empty list of letter classes`);
      const parts = ref.map((r) => this.ref(r, where));
      return { match: (g, d) => parts.some((p) => p.match(g, d)), label: parts.map((p) => p.label).join(" or "), name: ref.join(" or ") };
    }
    const m = compileSelector(ref, where);
    const label = ref.graphemes && Object.keys(ref).length === 1 ? ref.graphemes.map((g) => `⟨${g}⟩`).join(" or ") : "a matching letter";
    return { match: m, label };
  }

  private compileRule(r: SpellingRule, where: string): CompiledRule {
    if (!r || typeof r !== "object") throw new DictionaryError(`${where}: must be an object`);
    if (r.letters === undefined) throw new DictionaryError(`${where}: needs 'letters'`);
    const given = CONSTRAINTS.filter((c) => r[c] !== undefined);
    if (given.length !== 1) {
      throw new DictionaryError(`${where}: needs exactly one of ${CONSTRAINTS.join(", ")}${given.length ? ` (has ${given.join(", ")})` : ""}`);
    }
    const constraint = given[0]!;
    const letters = this.ref(r.letters, `${where}, letters`);
    const who = letters.name && letters.name !== "letter" ? ` (${letters.name})` : "";
    if (constraint === "only" || constraint === "never") {
      const position = r[constraint] as WordPosition;
      if (!POSITIONS.includes(position)) throw new DictionaryError(`${where}: '${constraint}' must be ${POSITIONS.join(", ")}`);
      const text = constraint === "only"
        ? { initial: "can only start a word", medial: "can only appear inside a word", final: "can only end a word" }[position]
        : { initial: "can't start a word", medial: "can't appear inside a word", final: "can't end a word" }[position];
      return { letters: letters.match, constraint, position, text: r.message ?? `${who} ${text}`.trim() };
    }
    const other = this.ref(r[constraint] as LetterRef, `${where}, ${constraint}`);
    const text = {
      followed_by: `must be followed by ${other.label}`,
      not_followed_by: `can't be followed by ${other.label}`,
      preceded_by: `must come after ${other.label}`,
      not_preceded_by: `can't come after ${other.label}`,
    }[constraint];
    return { letters: letters.match, constraint, other: other.match, text: r.message ?? `${who} ${text}`.trim() };
  }

  /** Letters of the alphabet matching a class name, list or selector (for showing what a class contains). */
  members(ref: LetterRef, alphabet: ReadonlyMap<string, GraphemeDef>): string[] {
    const { match } = this.ref(ref, "letters");
    return [...alphabet].filter(([g, d]) => match(g, d)).map(([g]) => g);
  }

  /** Problems in one form, given as tokens. */
  check(tokens: readonly Token[]): SpellingProblem[] {
    const out: SpellingProblem[] = [];
    const add = (p: SpellingProblem) => { if (!out.some((o) => o.message === p.message)) out.push(p); };
    const last = tokens.length - 1;
    const at = (i: number) => {
      const t = tokens[i];
      return t && "def" in t ? t : undefined;
    };
    tokens.forEach((t, i) => {
      if ("unknown" in t) {
        add({ rule: "alphabet", letter: t.unknown, message: `⟨${t.unknown}⟩ is not in the alphabet` });
        return;
      }
      // A one-letter word is both initial and final.
      const isAt = (p: WordPosition) => (p === "medial" ? i !== 0 && i !== last : p === "initial" ? i === 0 : i === last);
      this.rules.forEach((r, n) => {
        if (!r.letters(t.graph, t.def)) return;
        let ok = true;
        if (r.constraint === "only") ok = isAt(r.position!);
        else if (r.constraint === "never") ok = !isAt(r.position!);
        else {
          const nb = r.constraint.includes("followed") ? at(i + 1) : at(i - 1);
          const hit = nb !== undefined && r.other!(nb.graph, nb.def);
          ok = r.constraint.startsWith("not_") ? !hit : hit;
        }
        if (!ok) add({ rule: n, letter: t.graph, message: `⟨${t.graph}⟩ ${r.text}` });
      });
    });
    return out;
  }
}
