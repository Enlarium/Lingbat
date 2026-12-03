// Searching what can be edited besides lexemes and forms: the language's name and
// description, parts of speech, features, inflection classes, letters and spelling.

import type { LanguageSettings } from "./lexicon.ts";
import type { Orthography } from "./orthography.ts";
import type { LetterRef, PatternDef, RuleSpec } from "./types.ts";

export type SearchArea = "language" | "pos" | "feature" | "class" | "letter" | "letterClass" | "rule";

export interface SearchHit {
  area: SearchArea;
  /** What was found: a class, feature, letter, … (for a rule, its description). */
  name: string;
  /** Where in it the text was found, e.g. "description: Ends in a vowel". */
  matches: string[];
}

const ruleTexts = (spec: RuleSpec): string[] =>
  (Array.isArray(spec) ? spec : [spec]).map((r) => (typeof r === "string" ? r : `${r.match} → ${r.replace}`));

/** A class's own text: what it says itself, not what it inherits. */
function classFields(def: PatternDef): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (def.description) out.push(["description", def.description]);
  for (const slot of def.slots ?? []) {
    for (const v of Object.values(slot.affix ?? {})) for (const a of [v].flat()) out.push(["ending", a]);
  }
  for (const table of Object.values(def.affix_overrides ?? {})) {
    for (const v of Object.values(table)) for (const a of [v].flat()) out.push(["ending", a]);
  }
  for (const [form, spec] of Object.entries(def.forms ?? {})) {
    out.push(["form name", form]);
    for (const t of ruleTexts(spec)) out.push([`rule for ${form}`, t]);
  }
  for (const [stem, spec] of Object.entries(def.stems ?? {})) {
    out.push(["stem", stem]);
    for (const t of ruleTexts(spec)) out.push([`${stem} stem`, t]);
  }
  for (const r of def.phonology ?? []) out.push(["sound rule", `${r.match} → ${r.replace}`]);
  return out;
}

/** The letters or classes a spelling rule names, as shown and searched. */
function refText(ref: LetterRef | undefined): string {
  if (ref === undefined) return "";
  if (typeof ref === "string") return ref;
  if (Array.isArray(ref)) return ref.join(" or ");
  return [...(ref.graphemes ?? []).map((g) => `⟨${g}⟩`), ref.class, ref.spelling, ref.sound].filter(Boolean).join(" ");
}

/** Everything containing the text (compared as the language compares forms), in menu order. */
export function searchSettings(settings: LanguageSettings, orthography: Orthography, query: string): SearchHit[] {
  const q = orthography.key(query.trim());
  if (!q) return [];
  const has = (text: unknown): boolean => typeof text === "string" && orthography.key(text).includes(q);
  const hits: SearchHit[] = [];
  /** Add a hit if the name or any field matches; `fields` are [label, text]. */
  const add = (area: SearchArea, name: string, fields: Array<[string, unknown]> = []) => {
    const matches = [...new Set(fields.filter(([, t]) => has(t)).map(([label, t]) => `${label}: ${t}`))];
    if (has(name) || matches.length) hits.push({ area, name, matches });
  };

  const { name, description } = settings as { name?: unknown; description?: unknown };
  const language: Array<[string, unknown]> = [["name", name], ["description", description]];
  if (language.some(([, t]) => has(t))) add("language", typeof name === "string" ? name : "this language", language);

  const o = settings.orthography ?? {};
  for (const [letter, def] of Object.entries(o.graphemes ?? {})) {
    add("letter", letter, Object.entries(def).filter(([k]) => k !== "class").map(([k, v]) => [k === "ipa" ? "pronunciation" : k, v]));
  }
  for (const [cls, sel] of Object.entries(o.letter_classes ?? {})) {
    add("letterClass", cls, [["letters", sel.graphemes?.join(" ")], ["spelling", sel.spelling], ["sound", sel.sound]]);
  }
  (o.spelling_rules ?? []).forEach((r, i) => {
    const target = r.followed_by ?? r.not_followed_by ?? r.preceded_by ?? r.not_preceded_by;
    const text = `${refText(r.letters)}: ${orthography.spelling.descriptions[i] ?? r.message ?? ""}`;
    add("rule", text, [["letters", refText(target)]]);
  });

  for (const pos of Object.keys(settings.paradigms ?? {})) add("pos", pos);
  for (const [feature, def] of Object.entries(settings.features ?? {})) {
    add("feature", feature, def.values.map((v) => ["value", v]));
  }
  for (const [cls, def] of Object.entries(settings.patterns ?? {})) add("class", cls, classFields(def));
  return hits;
}
