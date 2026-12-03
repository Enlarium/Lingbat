import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CollisionError, DictionaryError, Lexicon, grammar, parseAlphabet, pythonRegexToJs, pythonReplacementToJs, statistics, statisticsStepwise, summarizeCollisions, searchSettings, groupCells, labelSpec, formatStatistics,
  type DictionaryFile,
} from "../src/index.ts";
import { loadDictionary, saveDictionary, withDictionary } from "../src/node/store.ts";
import { listVersions, readVersion, recordVersion, undoTarget } from "../src/node/history.ts";
import { CHECKPOINT, pushVersion, readChain, toChain, versionText, type ChainVersion } from "../src/versions.ts";
import { applyDelta, diff } from "../src/delta.ts";
import { describeChanges } from "../src/diff.ts";
import { zip, unzip } from "../src/zip.ts";
import { packLanguage, unpackLanguage, slug, splitDictionary, joinDictionary } from "../src/package.ts";

const read = (name: string): DictionaryFile =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const formsOf = (lex: Lexicon, stem: string, filter: Record<string, string>) => {
  const w = lex.find(stem)[0]!;
  return lex.paradigm(w.id)
    .filter((c) => Object.entries(filter).every(([f, v]) => c.values[f] === v))
    .map((c) => c.forms.join("/"));
};

// ---- Python-format compatibility --------------------------------------------

test("python regex and replacement conversion", () => {
  assert.equal(pythonRegexToJs("([^aeiou])y\\Z"), "([^aeiou])y$");
  assert.equal(pythonRegexToJs("\\A(?P<c>x)(?P=c)"), "^(?<c>x)\\k<c>");
  assert.equal(pythonRegexToJs("[\\Z]"), "[\\Z]");
  assert.equal(pythonReplacementToJs("\\1ies"), "$1ies");
  assert.equal(pythonReplacementToJs("\\g<c>$"), "$<c>$$");
});

test("a format-1 (Python) dictionary loads and behaves the same", () => {
  const v1 = {
    patterns: {
      noun: { pos: "noun", forms: { singular: "", plural: [{ match: "([^aeiou])y\\Z", replace: "\\1ies" }, "s"] } },
      verb: { pos: "verb", forms: { base: "", past: "ed" } },
    },
    words: [
      { stem: "city", pos: "noun", pattern: "noun" },
      { stem: "see", pos: "verb", pattern: "verb", overrides: { past: "saw" } },
      { stem: "saw", pos: "noun", pattern: "noun" },
    ],
  };
  const lex = new Lexicon(v1);
  assert.equal(lex.loadedVersion, 1);
  assert.deepEqual(formsOf(lex, "city", {}), ["city", "cities"]);
  const c = lex.findCollisions();
  assert.equal(c.length, 1);
  assert.equal(c[0]!.key, "saw");
  assert.deepEqual(summarizeCollisions(c), ["saw (noun) ↔ see (verb): 1 form ('saw')"]);
  assert.equal(lex.toJSON().format_version, 2);
  assert.equal((lex.toJSON().patterns.noun!.forms!.plural as Array<{ replace: string }>)[0]!.replace, "$1ies");
});

// ---- language.json: the language under development ---------------------------

const language = () => read("language.json");
/** language.json plus extra patterns (and no words, so they can't get in the way). */
const withPatterns = (patterns: DictionaryFile["patterns"]): DictionaryFile => {
  const base = language();
  return { ...base, words: [], patterns: { ...base.patterns, ...patterns } };
};

test("collisions are rejected unless allowed", () => {
  const lex = new Lexicon(language());
  const def = { stem: "tel", pos: "noun", pattern: "noun_b", gloss: "pupil" };
  assert.throws(() => lex.addWord(def), CollisionError);
  assert.equal(lex.dirty, false);
  const { collisions } = lex.addWord(def, { allowCollisions: true });
  assert.ok(collisions.some((c) => c.key === "tel"));
  assert.equal(lex.dirty, true);
  assert.throws(() => lex.addWord(def, { allowCollisions: true }), /identical definition/);
  assert.throws(() => lex.addWord({ stem: "x", pos: "noun", pattern: "noun_a", overrides: { "case=nmo": "y" } }), /not a value of "case"/);
  assert.throws(() => lex.addWord({ stem: "x", pos: "adjective", pattern: "noun_a" }), /is for noun, not adjective/);
});

test("editing a lexeme asks only about forms it newly shares", () => {
  const lex = new Lexicon(language());
  const { id } = lex.addWord({ stem: "telka", pos: "noun", pattern: "noun_a", gloss: "pair" }, { allowCollisions: true }); // = tel's dual
  const w = lex.getWord(id)!;
  lex.updateWord(id, { ...w.def, note: "shares forms already" });               // nothing new: no question
  assert.throws(() => lex.updateWord(id, { ...w.def, overrides: { "number=sg|case=nom": "tel" } }), CollisionError); // new: tel's own form
  assert.ok(lex.updateWord(id, { ...w.def, overrides: { "number=sg|case=nom": "tel" } }, { allowCollisions: true }).length > 0);
});

test("cell counts per part of speech, and fewer after merges", () => {
  const lex = new Lexicon(language());
  assert.equal(lex.getPattern("noun_a")!.cells.length, 3 * 11);       // number × case
  assert.equal(lex.getPattern("adj_a")!.cells.length, 3 * 3 * 11);    // gender × number × case
  assert.equal(lex.getPattern("det_a")!.cells.length, 3 * 3 * 11);
  assert.equal(lex.getPattern("pron_gendered")!.cells.length, 3 * 11); // gender × case
  const canonical = (stem: string) => new Set(lex.paradigm(lex.find(stem)[0]!.id).map((c) => c.canonical)).size;
  assert.equal(canonical("tel"), 33);
  assert.equal(canonical("selı"), 2 * 11);  // noun_b: dual = plural
  assert.equal(canonical("kal"), 99);
  assert.equal(canonical("ho"), 33);
  assert.equal(canonical("nu"), 11);        // pron_plain: one form per case
});

test("slots, phonology and overrides", () => {
  const lex = new Lexicon(language());
  assert.deepEqual(formsOf(lex, "tel", { number: "sg", case: "acc" }), ["teln"]);
  assert.deepEqual(formsOf(lex, "tel", { number: "pl", case: "com" }), ["telrıkem"]);
  assert.deepEqual(formsOf(lex, "selı", { number: "sg", case: "voc" }), ["selı"]);   // vowel + vowel: hiatus
  assert.deepEqual(formsOf(lex, "kal", { gender: "f", number: "du", case: "gen" }), ["kalrakas"]);
  assert.deepEqual(formsOf(lex, "ho", { gender: "n", case: "dat" }), ["hotule"]);
  const me = lex.paradigm(lex.find("me")[0]!.id).filter((c) => c.values.case === "voc");
  assert.ok(me.every((c) => c.status === "missing" && c.forms.length === 0));      // override: null
});

test("derived stems, stem selection and affix overrides", () => {
  const lex = new Lexicon(withPatterns({
    noun_obl: {
      extends: "noun_a",
      stems: { oblique: [{ match: "a$", replace: "e" }] },
      stem_selection: [{ when: "case=gen,dat,loc,abl,all", stem: "oblique" }],
      affix_overrides: { case: { gen: "z" } },
    },
  }));
  const { id } = lex.addWord({ stem: "dana", pos: "noun", pattern: "noun_obl" });
  const { id: id2 } = lex.addWord({ stem: "vesa", pos: "noun", pattern: "noun_obl", stems: { oblique: "vis" } });
  const form = (wid: number, key: string) => lex.paradigm(wid).find((c) => c.key === key)!.forms;
  assert.deepEqual(form(id, "number=sg|case=loc"), ["daneta"]);   // derived oblique stem
  assert.deepEqual(form(id, "number=sg|case=gen"), ["danez"]);    // affix_overrides
  assert.deepEqual(form(id, "number=sg|case=acc"), ["danan"]);    // default stem
  assert.deepEqual(form(id2, "number=sg|case=dat"), ["visle"]);   // word-supplied oblique stem
  assert.throws(() => lex.addWord({ stem: "x", pos: "noun", pattern: "noun_a", stems: { oblique: "y" } }), /never uses a stem/);
});

test("merged cells share their canonical form and are not reported as collisions", () => {
  const lex = new Lexicon(language());
  const seli = lex.paradigm(lex.find("selı")[0]!.id);
  const du = seli.find((c) => c.key === "number=du|case=nom")!;
  assert.equal(du.merged, true);
  assert.equal(du.canonical, "number=pl|case=nom");
  assert.deepEqual(du.forms, ["selırı"]);
  const nu = lex.paradigm(lex.find("nu")[0]!.id).find((c) => c.key === "gender=f|case=acc")!;
  assert.deepEqual([nu.merged, nu.canonical, nu.forms], [true, "gender=m|case=acc", ["nun"]]);
  assert.equal(lex.findCollisions().length, 0);
  assert.equal(lex.lookup("selırın").length, 1, "merged cells are not separate occurrences");
});

test("most specific override wins; overrides on merged-away cells are errors", () => {
  const lex = new Lexicon(language());
  const { id } = lex.addWord({
    stem: "pel", pos: "noun", pattern: "noun_b",
    overrides: { "case=com": "X", "case=com|number=sg": "Y" },
  });
  const cells = lex.paradigm(id);
  assert.deepEqual(cells.find((c) => c.key === "number=sg|case=com")!.forms, ["Y"]);
  assert.deepEqual(cells.find((c) => c.key === "number=pl|case=com")!.forms, ["X"]);
  assert.deepEqual(cells.find((c) => c.key === "number=du|case=com")!.forms, ["X"]);  // merged into pl
  assert.throws(
    () => lex.addWord({ stem: "zop", pos: "noun", pattern: "noun_b", overrides: { "number=du": "Q" } }),
    /applies to no form/,
  );
});

test("validation catches bad definitions", () => {
  const bad = (p: object) => new Lexicon(withPatterns({ bad: p as DictionaryFile["patterns"][string] }));
  assert.throws(() => bad({ pos: "noun", slots: [{ features: ["case"], affix: { nom: "" } }] }), /no affix for "acc"/);
  assert.throws(() => bad({ pos: "noun", slots: [{ features: ["gender"], affix: { "*": "" } }] }), /not in the noun paradigm/);
  assert.throws(() => bad({ extends: "noun_a", affix_overrides: { case: { gne: "x" } } }), /never used/);
  assert.throws(() => bad({ extends: "noun_a", merge: { number: { du: "pl", pl: "du" } } }), /cycle/);
  assert.throws(() => bad({ extends: "noun_a", merge: { case: { nom: "nominative" } } }), DictionaryError);
  assert.throws(() => bad({ extends: "nowhere" }), DictionaryError);
  const base = language();
  assert.throws(() => new Lexicon({ ...base, paradigms: { ...base.paradigms, verb: ["clusivity", "person", "number"] } }), /must come earlier/);
});

test("word-level merge null cancels an inherited merge", () => {
  const lex = new Lexicon(language());
  const { id } = lex.addWord({ stem: "lom", pos: "noun", pattern: "noun_b", merge: { number: { du: null } } });
  const du = lex.paradigm(id).find((c) => c.key === "number=du|case=nom")!;
  assert.equal(du.merged, false);
  assert.deepEqual(du.forms, ["lomka"]);
});

// ---- runtime changes and saving ---------------------------------------------

test("update, remove, unknown fields round-trip", () => {
  const data = language();
  (data.words[0] as Record<string, unknown>).notes = "keep me";   // an older free-text field: becomes the note
  const lex = new Lexicon(data);
  const out = lex.toJSON();
  assert.equal(out.description, data.description);
  assert.equal(out.words[0]!.note, "keep me");
  assert.equal(out.words[0]!.notes, undefined);
  assert.deepEqual(out.patterns.noun_b!.intrinsic, { gender: "f" });                      // "inherent" is now "intrinsic"
  assert.deepEqual(out.words.find((w) => w.stem === "nu")!.intrinsic, { number: "du", person: "1", clusivity: "incl" });
  const me = lex.find("me")[0]!;
  lex.updateWord(me.id, { ...me.def, overrides: {} });
  assert.deepEqual(formsOf(lex, "me", { gender: "m", case: "voc" }), ["me"]);
  assert.equal(lex.removeWhere("selı", "noun"), 1);
  assert.equal(lex.lookup("selırı").length, 0);
  assert.equal(lex.removeWhere("selı", "noun"), 0);
});

test("files: saved only when changed, atomically, and by withDictionary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lex-"));
  const path = join(dir, "d.json");
  writeFileSync(path, readFileSync(new URL("./fixtures/language.json", import.meta.url)));
  const before = readFileSync(path, "utf8");
  assert.equal(saveDictionary(loadDictionary(path), path), false);
  assert.equal(readFileSync(path, "utf8"), before);
  await withDictionary(path, (lex) => lex.addWord({ stem: "soli", pos: "noun", pattern: "noun_a" }));
  assert.equal(loadDictionary(path).find("soli").length, 1);
  await assert.rejects(withDictionary(path, (lex) => {
    lex.addWord({ stem: "bamu", pos: "noun", pattern: "noun_a" });
    throw new Error("boom");
  }));
  assert.equal(loadDictionary(path).find("bamu").length, 1, "work before an error is still saved");
  const fresh = join(dir, "new.json");
  await withDictionary(fresh, () => {});
  assert.ok(existsSync(fresh));
});

// ---- merges, intrinsic features, notes -----------------------------------------------

test("merges: in one context only; lexemes override; old language-wide merges move into classes", () => {
  const lex = new Lexicon(language());
  const a = lex.patternDef("noun_a")!;
  // Dual = plural, but only in the genitive.
  lex.updatePattern("noun_a", { ...a, merge: { number: { du: { to: "pl", when: "case=gen" } } } });
  const cell = (stem: string, key: string) => lex.paradigm(lex.find(stem)[0]!.id).find((c) => c.key === key)!;
  assert.deepEqual([cell("tel", "number=du|case=gen").merged, cell("tel", "number=du|case=gen").canonical], [true, "number=pl|case=gen"]);
  assert.equal(cell("tel", "number=du|case=nom").merged, false);
  // Several contexts: first match wins.
  lex.updatePattern("noun_a", { ...a, merge: { number: { du: [{ to: "pl", when: "case=gen" }, { to: "sg", when: "case=voc" }] } } });
  assert.equal(cell("tel", "number=du|case=voc").canonical, "number=sg|case=voc");
  // A lexeme's special merge replaces its class's for that value.
  const tel = lex.find("tel")[0]!;
  lex.updateWord(tel.id, { ...tel.def, merge: { number: { du: null } } });
  assert.equal(cell("tel", "number=du|case=gen").merged, false);
  // Mistakes are caught.
  assert.throws(() => lex.updatePattern("noun_a", { ...a, merge: { number: { du: { to: "pl", when: "number=sg" } } } }), /can't name "number" itself/);
  assert.throws(() => lex.updatePattern("noun_a", { ...a, merge: { number: { du: { to: "pl", when: "case=xx" } } } }), /not a value of "case"/);
  // A file with language-wide merges: they move into the base classes, forms unchanged.
  const old = { ...language(), merge: { number: { du: "pl" } } };
  const moved = new Lexicon(old);
  assert.equal(moved.toJSON().merge, undefined);
  assert.deepEqual(moved.patternDef("noun_a")!.merge, { number: { du: "pl" } });
  assert.deepEqual(moved.patternDef("adj_a")!.merge, { number: { du: "pl" } });
  assert.equal(moved.patternDef("pron_gendered")!.merge, undefined, "pronouns have no number");
});

test("classes that don't inflect for a feature; intrinsic features per part of speech; notes", () => {
  const lex = new Lexicon(language());
  // Parts of speech declare intrinsic features (inferred here from the values already used).
  assert.deepEqual(lex.intrinsicByPos, { noun: ["gender"], pronoun: ["number", "person", "clusivity", "junctivity"] });
  // A pronoun class that doesn't inflect for gender: one form for all genders, and gender becomes intrinsic.
  lex.addPattern("pron_one", { pos: "pronoun", slots: [{ name: "case", features: ["case"], affix: Object.fromEntries(lex.space.get("case").values.map((v) => [v, ""])) }], uninflected: ["gender"] });
  const { id } = lex.addWord({ stem: "su", pos: "pronoun", pattern: "pron_one", intrinsic: { gender: "f", person: "3", number: "sg" }, note: "she, it" });
  const cells = lex.paradigm(id);
  assert.ok(cells.filter((c) => c.values.gender !== "m").every((c) => c.merged), "f and n share the m form");
  assert.deepEqual(lex.intrinsicFeaturesOf("pronoun", "pron_one"), ["number", "person", "clusivity", "junctivity", "gender"]);
  assert.deepEqual(lex.intrinsicValues(id), { gender: "f", person: "3", number: "sg" });
  assert.equal(lex.getWord(id)!.def.note, "she, it");
  // Class defaults, and checking.
  assert.deepEqual(lex.intrinsicValues(lex.find("selı")[0]!.id), { gender: "f" });          // from noun_b
  assert.throws(() => lex.addWord({ stem: "x", pos: "noun", pattern: "noun_a", intrinsic: { person: "1" } }), /"person" isn't an intrinsic feature here \(gender\)/);
  assert.throws(() => lex.addWord({ stem: "x", pos: "noun", pattern: "noun_a", intrinsic: { gender: "q" } }), /"q" is not a value of "gender"/);
  assert.throws(() => lex.addWord({ stem: "x", pos: "noun", pattern: "noun_a", note: 3 as never }), /'note' must be text/);
  assert.throws(() => lex.addPattern("bad", { extends: "noun_a", uninflected: ["person"] }), /isn't in the noun paradigm/);

  // Switching a feature's role for a part of speech.
  let f = grammar.setFeatureRole(lex.toJSON(), "noun", "gender", "none");
  assert.equal(f.intrinsic?.noun, undefined);
  assert.equal(f.patterns.noun_b!.intrinsic, undefined, "values for it are dropped");
  f = grammar.setFeatureRole(f, "adjective", "gender", "intrinsic");
  assert.deepEqual([f.paradigms!.adjective, f.intrinsic!.adjective], [["number", "case"], ["gender"]]);
  assert.equal(grammar.featureRole(f, "adjective", "gender"), "intrinsic");
  lex.replaceGrammar(f);
  assert.equal(lex.getPattern("adj_a")!.cells.length, 3 * 11);
  // Renames reach intrinsic values, merge targets and conditions.
  const g = lex.toJSON();
  g.patterns.noun_a!.merge = { number: { du: { to: "pl", when: "case=gen,voc" } } };
  const h = grammar.renameValue(grammar.renameValue(grammar.renameFeature(g, "case", "kase"), "kase", "gen", "genitive"), "number", "pl", "plural");
  assert.deepEqual(h.patterns.noun_a!.merge, { number: { du: { to: "plural", when: "kase=genitive,voc" } } });
  assert.deepEqual(h.words.find((w) => w.stem === "su")!.intrinsic, { gender: "f", person: "3", number: "sg" });
  const removed = grammar.removeValue(g, "case", "gen");
  assert.deepEqual(removed.patterns.noun_a!.merge, { number: { du: { to: "pl", when: "case=voc" } } });
  new Lexicon(h);
});

// ---- inflection classes at runtime ----------------------------------------------

test("classes: add, preview, update (with dependents), all-or-nothing", () => {
  const lex = new Lexicon(language());
  lex.addPattern("noun_c", { extends: "noun_a", affix_overrides: { case: { gen: "z" } } });
  assert.throws(() => lex.addPattern("noun_c", { extends: "noun_a" }), /already exists/);
  assert.throws(() => lex.addPattern(" x", { extends: "noun_a" }), /pattern name/);
  const { cells } = lex.previewPattern("noun_c", lex.patternDef("noun_c")!, { stem: "pel" });
  assert.deepEqual(cells.find((c) => c.key === "number=sg|case=gen")!.forms, ["pelz"]);

  // Changing noun_a regenerates its words and noun_b's (which extends it).
  const a = lex.patternDef("noun_a")!;
  a.slots![0]!.affix.du = "ko";
  lex.updatePattern("noun_a", a);
  assert.deepEqual(formsOf(lex, "tel", { number: "du", case: "nom" }), ["telko"]);
  assert.ok(lex.dirty);
  const b = lex.patternDef("noun_b")!;
  lex.updatePattern("noun_b", { ...b, merge: {} });                       // un-merge the dual
  assert.deepEqual(formsOf(lex, "selı", { number: "du", case: "nom" }), ["selıko"]);

  // A change that breaks a word changes nothing.
  const before = lex.serialize();
  assert.throws(() => lex.updatePattern("pron_plain", { extends: "pron_gendered", merge: { case: { voc: "nom" } } }),
    /breaks a lexeme: me .*applies to no form/);
  assert.throws(() => lex.updatePattern("noun_a", { pos: "noun", slots: [] }), DictionaryError);
  assert.equal(lex.serialize(), before);
});

test("classes: new collisions need confirmation; checkPattern is a dry run", () => {
  const lex = new Lexicon(language());
  const a = lex.patternDef("noun_a")!;
  lex.addWord({ stem: "telra", pos: "noun", pattern: "noun_a", gloss: "x" });
  const draft = { ...a, slots: [{ ...a.slots![0]!, affix: { ...a.slots![0]!.affix, du: "ra" } }, a.slots![1]!] };
  assert.ok(lex.checkPattern("noun_a", draft).some((c) => c.key === "telra"));
  assert.ok(lex.patternDef("noun_a")!.slots![0]!.affix.du === "ka", "dry run changed nothing");
  assert.throws(() => lex.updatePattern("noun_a", draft), CollisionError);
  assert.ok(lex.updatePattern("noun_a", draft, { allowCollisions: true }).length > 0);
  assert.deepEqual(lex.checkPattern("noun_a", draft), [], "collisions that already exist are not new");
});

test("classes: rename and remove", () => {
  const lex = new Lexicon(language());
  lex.renamePattern("noun_a", "decl_1");
  assert.equal(lex.find("tel")[0]!.pattern, "decl_1");
  assert.equal(lex.patternDef("noun_b")!.extends, "decl_1");
  assert.ok(!lex.patternNames.includes("noun_a"));
  assert.deepEqual(formsOf(lex, "selı", { number: "du", case: "nom" }), ["selırı"]);
  assert.throws(() => lex.renamePattern("decl_1", "noun_b"), /already exists/);
  assert.throws(() => lex.removePattern("decl_1"), /used by 2 lexemes/);
  assert.throws(() => lex.removePattern("adj_a"), /used by 1 lexeme/);
  lex.removeWhere("ho", "pronoun");
  assert.throws(() => lex.removePattern("pron_gendered"), /extended by pron_plain/);
  lex.removePattern("adj_b");
  assert.ok(!lex.patternNames.includes("adj_b"));
  assert.deepEqual(lex.patternUsage("decl_1"), { words: 2, extendedBy: ["noun_b"] });
  const out = lex.toJSON();
  assert.ok(!("noun_a" in out.patterns) && !("adj_b" in out.patterns));
  assert.equal(new Lexicon(out).find("selı")[0]!.pattern, "noun_b", "saved file loads again");
});

// ---- grammar: parts of speech, features and values ----------------------------------

test("grammar: add, rename and remove values, carried through classes and words", () => {
  const lex = new Lexicon(language());
  // A new case copies another case's endings, so every class stays complete.
  let f = grammar.addValue(lex.toJSON(), "case", "ess", "loc");
  lex.replaceGrammar(f);
  assert.deepEqual(formsOf(lex, "tel", { number: "pl", case: "ess" }), ["telrıta"]);
  assert.equal(lex.patternDef("noun_a")!.slots![1]!.affix.ess, "ta");

  // Renaming a value renames ending keys, merges and non-standard forms.
  f = grammar.renameValue(lex.toJSON(), "number", "du", "dual");
  assert.deepEqual(f.patterns.noun_b!.merge, { number: { dual: "pl" } });
  f = grammar.renameValue(f, "case", "voc", "vocative");
  assert.deepEqual(f.words.find((w) => w.stem === "me")!.overrides, { "case=vocative": null });
  lex.replaceGrammar(f);
  assert.deepEqual(formsOf(lex, "selı", { number: "dual", case: "nom" }), ["selırı"]);
  assert.ok(lex.getWord(lex.find("tel")[0]!.id), "ids survive");

  // Removing a value removes its endings, merges and non-standard forms.
  f = grammar.removeValue(lex.toJSON(), "number", "dual");
  assert.equal(f.patterns.noun_b!.merge, undefined);
  f = grammar.removeValue(f, "case", "vocative");
  assert.equal(f.words.find((w) => w.stem === "me")!.overrides, undefined);
  lex.replaceGrammar(f);
  assert.equal(lex.getPattern("noun_a")!.cells.length, 2 * 11);
  assert.throws(() => grammar.removeValue(lex.toJSON(), "gender", "zz"), /no value "zz"/);
});

test("grammar: features in paradigms, parts of speech, all-or-nothing", () => {
  const lex = new Lexicon(language());
  // A feature added to a paradigm gets an empty slot in each base class.
  let f = grammar.addFeature(lex.toJSON(), "definiteness", ["indef", "def"]);
  f = grammar.addParadigmFeature(f, "noun", "definiteness");
  assert.deepEqual(f.patterns.noun_a!.slots!.at(-1), { features: ["definiteness"], affix: { indef: "", def: "" } });
  assert.equal(f.patterns.noun_b!.slots, undefined, "classes based on others inherit the slot");
  lex.replaceGrammar(f);
  assert.equal(lex.getPattern("noun_b")!.cells.length, 33 * 2);
  f = grammar.moveParadigmFeature(lex.toJSON(), "noun", "definiteness", 0);
  assert.deepEqual(f.paradigms!.noun, ["definiteness", "number", "case"]);
  f = grammar.renameFeature(f, "definiteness", "def");
  assert.deepEqual(f.patterns.noun_a!.slots!.at(-1)!.features, ["def"]);
  lex.replaceGrammar(f);
  f = grammar.removeParadigmFeature(lex.toJSON(), "noun", "def");
  assert.equal(f.patterns.noun_a!.slots!.length, 2);
  f = grammar.removeFeature(f, "def");
  lex.replaceGrammar(f);
  assert.equal(lex.getPattern("noun_a")!.cells.length, 33);

  // Parts of speech.
  f = grammar.renamePartOfSpeech(lex.toJSON(), "noun", "substantive");
  lex.replaceGrammar(f);
  assert.equal(lex.find("tel")[0]!.pos, "substantive");
  assert.equal(lex.getPattern("noun_b")!.pos, "substantive");
  assert.throws(() => grammar.removePartOfSpeech(lex.toJSON(), "substantive"), /used by the classes noun_a, noun_b/);
  f = grammar.addPartOfSpeech(lex.toJSON(), "verb", ["person", "number", "clusivity", "junctivity"]);
  lex.replaceGrammar(f);
  assert.deepEqual(grammar.partOfSpeechUsage(lex.toJSON(), "verb"), { classes: [], words: 0 });
  lex.replaceGrammar(grammar.removePartOfSpeech(lex.toJSON(), "verb"));

  // A change that breaks something changes nothing.
  const before = lex.serialize();
  assert.throws(() => lex.replaceGrammar(grammar.setAppliesWhen(lex.toJSON(), "gender", "number=pl")), /must come earlier|depends/);
  assert.throws(() => lex.replaceGrammar(grammar.addPartOfSpeech(lex.toJSON(), "x", ["clusivity"])), /must come earlier|depends/);
  assert.throws(() => lex.replaceGrammar({ ...lex.toJSON(), words: [] }), /current lexemes/);
  assert.equal(lex.serialize(), before);
});

test("grammar: new collisions need confirmation", () => {
  const lex = new Lexicon(language());
  lex.addWord({ stem: "telra", pos: "noun", pattern: "noun_a" });
  // Make the dual ending "ra": tel's dual becomes telra.
  const f = lex.toJSON();
  f.patterns.noun_a!.slots![0]!.affix.du = "ra";
  assert.ok(lex.checkGrammar(f).some((c) => c.key === "telra"));
  assert.throws(() => lex.replaceGrammar(f), CollisionError);
  assert.ok(lex.replaceGrammar(f, { allowCollisions: true }).length > 0);
});

// ---- alphabet and pronunciation -----------------------------------------------

test("alphabet: Graph/Phone tables under Consonants and Vowels headings", () => {
  const g = parseAlphabet(`# Language
### Consonants
#### Plosives
| Graph | Phone | Transcribe |
|:-----:|:-----:|:----------:|
|   p   |  /p/  |     \`p\`    |
|  pp   | /pː/  |    \`pp\`    |
|  t\u0326   | /tʲ/  |  x  |
### Vowels
| Graph | Phone |
|---|---|
| a | /ɑ/ |
| ae | /ae̯/ |
## Syllabics
| Graph | Phone |
|---|---|
| zz | /ignored/ |
<!--
### Consonants
| Graph | Phone |
|---|---|
| q | /commented/ |
-->
`);
  assert.deepEqual(Object.keys(g), ["p", "pp", "ț", "a", "ae"]);   // NFC: t + comma below = ț
  assert.deepEqual(g.pp, { ipa: "pː", class: "consonant", transcribe: "`pp`" });   // extra columns are kept
  assert.deepEqual(g.ae, { ipa: "ae̯", class: "vowel" });
  assert.throws(() => parseAlphabet("### Vowels\n| Graph | Phone |\n|-|-|\n| a | /a/ |\n| a | /ɑ/ |"), /defined twice/);
  assert.throws(() => parseAlphabet("# nothing here"), /no Graph\/Phone tables/);
  // A Class column works under any heading, in any language.
  const k = parseAlphabet("## Lautinventar\n| Graph | Phone | Class |\n|-|-|-|\n| ß | /s/ | consonant |\n| ä | /ɛ/ | vowel |");
  assert.deepEqual(k, { ß: { ipa: "s", class: "consonant" }, ä: { ipa: "ɛ", class: "vowel" } });
});

test("transcription: longest graphemes, diphthongs, diaeresis, unknown letters", () => {
  const lex = new Lexicon(language());
  const ipa = (s: string) => lex.orthography.transcribe(s).ipa;
  assert.ok(lex.orthography.hasAlphabet);
  assert.equal(ipa("tal"), "/tɑl/");
  assert.equal(ipa("pp\u0326ata"), "/ˈpːʲɑ.tɑ/");          // pp̦ before pp before p
  assert.equal(ipa("ța"), ipa("t\u0326a"));                 // precomposed or not
  assert.equal(ipa("tsana"), "/ˈt͜sɑ.nɑ/");                  // digraph
  assert.equal(ipa("aeka"), "/ˈae̯.kʰɑ/");                   // diphthong
  assert.equal(ipa("aëka"), "/ˈɑ.e.kʰɑ/");                  // diaeresis: two vowels
  assert.equal(ipa("ǎmu"), "/ˈʔhɑː.mu/");                   // breathing belongs to the onset
  assert.equal(ipa("TAL"), "/tɑl/");                        // case-insensitive
  assert.deepEqual(lex.orthography.transcribe("seli"), { ipa: "/sel⟨i⟩/", unknown: ["i"], syllables: 1 });
  assert.deepEqual(lex.orthography.letters("ppata"), ["pp", "a", "t", "a"]); // graphemes count as letters
});

test("spelling: letter classes and every kind of rule", () => {
  const graphemes = {
    t: { ipa: "t", class: "consonant" as const }, "ț": { ipa: "tʲ", class: "consonant" as const },
    h: { ipa: "h", class: "consonant" as const }, l: { ipa: "l", class: "consonant" as const },
    a: { ipa: "ɑ", class: "vowel" as const }, "à": { ipa: "hɑ", class: "vowel" as const },
    "ɛ": { ipa: "ɛ", class: "vowel" as const }, "ꞛ": { ipa: "æ", class: "vowel" as const },
  };
  const orthography = {
    graphemes,
    letter_classes: {
      "weak consonant": { class: "consonant" as const, spelling: "\\u0326" },
      "weak vowel": { graphemes: ["ɛ"] },
      "semiweak vowel": { graphemes: ["ꞛ"] },
      breathing: { class: "vowel" as const, sound: "^h" },
    },
    spelling_rules: [
      { letters: "weak consonant", followed_by: "vowel" },
      { letters: ["weak vowel", "semiweak vowel"], never: "final" as const },
      { letters: "weak vowel", not_preceded_by: "weak consonant" },
      { letters: "breathing", only: "initial" as const },
      { letters: { graphemes: ["h"] }, only: "medial" as const },
      { letters: { graphemes: ["l"] }, not_followed_by: { graphemes: ["l"] }, message: "no double l" },
      { letters: { graphemes: ["t"] }, preceded_by: "letter" },
    ],
  };
  const lex = new Lexicon({ ...language(), words: [], patterns: {}, orthography });
  const rules = (w: string) => lex.orthography.check(w).map((p) => p.rule);
  assert.deepEqual(rules("ata"), []);
  assert.deepEqual(rules("ati"), ["alphabet"]);
  assert.deepEqual(rules("atț"), [0]);                       // weak consonant last
  assert.deepEqual(rules("atțl"), [0]);
  assert.deepEqual(rules("alɛ"), [1]);
  assert.deepEqual(rules("alꞛ"), [1]);
  assert.deepEqual(rules("ațɛla"), [2]);
  assert.deepEqual(rules("làla"), [3]);
  assert.deepEqual(rules("àla"), []);
  assert.deepEqual(rules("halah"), [4]);                     // one message for both ends
  assert.deepEqual(rules("alla"), [5]);
  assert.deepEqual(rules("ta"), [6]);
  const msg = (w: string) => lex.orthography.check(w).map((p) => p.message);
  assert.deepEqual(msg("atț"), ["⟨ț⟩ (weak consonant) must be followed by a vowel"]);
  assert.deepEqual(msg("alꞛ"), ["⟨ꞛ⟩ (weak vowel or semiweak vowel) can't end a word"]);
  assert.deepEqual(msg("ațɛla"), ["⟨ɛ⟩ (weak vowel) can't come after a weak consonant"]);
  assert.deepEqual(msg("halah"), ["⟨h⟩ can only appear inside a word"]);
  assert.deepEqual(msg("alla"), ["⟨l⟩ no double l"]);
  assert.deepEqual(lex.orthography.spelling.members("weak consonant", lex.orthography.alphabet), ["ț"]);

  // Mistakes in the rules are caught when the file loads.
  const bad = (o: object) => () => new Lexicon({ ...language(), words: [], patterns: {}, orthography: { graphemes, ...o } });
  assert.throws(bad({ spelling_rules: [{ letters: "nasal", only: "initial" }] }), /no letter class "nasal"/);
  assert.throws(bad({ spelling_rules: [{ letters: "vowel", only: "initial", never: "final" }] }), /exactly one of/);
  assert.throws(bad({ spelling_rules: [{ letters: "vowel", only: "start" }] }), /'only' must be/);
  assert.throws(bad({ letter_classes: { x: { spelling: "(" } } }), /not a valid regular expression/);
  assert.throws(bad({ letter_classes: { vowel: { graphemes: ["a"] } } }), /built in/);
  assert.throws(bad({ letter_classes: { x: { strength: "weak" } } }), /unknown field "strength"/);
  assert.throws(bad({ hiatus_mark: "ab" }), /hiatus_mark/);
});

test("spelling: every form of the dictionary; the hiatus mark is configurable", () => {
  const lex = new Lexicon(language());
  assert.deepEqual(lex.spellingProblems(), []);              // the fixture has no rules
  const f = lex.toJSON();
  f.orthography!.spelling_rules = [{ letters: { graphemes: ["h"] }, only: "medial" }];
  lex.setOrthography(f.orthography!);
  const found = lex.spellingProblems();
  assert.ok(found.length > 0 && found.every((x) => x.word.startsWith("ho ")));
  assert.ok(lex.dirty);
  assert.throws(() => lex.setOrthography({ spelling_rules: [{ letters: "x", only: "initial" }] }), /no letter class/);
  assert.equal(lex.spellingProblems().length, found.length, "a failed change leaves the rules as they were");
  assert.equal(new Lexicon({ ...language(), orthography: {} }).orthography.check("xyz").length, 0, "no alphabet, no checks");
  assert.equal(lex.orthography.transcribe("aëka").ipa, "/ˈɑ.e.kʰɑ/");
  const plain = new Lexicon({ ...language(), orthography: { ...language().orthography, hiatus_mark: "" } });
  assert.deepEqual(plain.orthography.transcribe("aëka").unknown, ["ë"]);   // no hiatus mark: ë is just an unknown letter
});

test("transcription: latin stress from syllable weight", () => {
  const lex = new Lexicon(language());
  const ipa = (s: string) => lex.orthography.transcribe(s).ipa;
  assert.equal(ipa("tal"), "/tɑl/");                 // monosyllable: unmarked
  assert.equal(ipa("tala"), "/ˈtɑ.lɑ/");             // disyllable: first
  assert.equal(ipa("talaka"), "/ˈtɑ.lɑ.kʰɑ/");       // light penult: antepenult
  assert.equal(ipa("talákan"), "/tɑˈlɑː.kʰɑn/");     // long vowel: heavy penult
  assert.equal(ipa("talaeka"), "/tɑˈlae̯.kʰɑ/");      // diphthong: heavy
  assert.equal(ipa("talanka"), "/tɑˈlɑn.kʰɑ/");      // coda consonant: heavy
  assert.equal(ipa("talakka"), "/tɑˈlɑ.kːʰɑ/");      // following geminate closes the penult
  assert.equal(ipa("tallaka"), "/ˈtɑ.lːɑ.kʰɑ/");     // ...but not the syllable it starts
  const plain = new Lexicon({ ...language(), orthography: { ...language().orthography, stress: "none" } });
  assert.equal(plain.orthography.transcribe("talaka").ipa, "/tɑ.lɑ.kʰɑ/");
  assert.throws(() => new Lexicon({ ...language(), orthography: { stress: "second" as never } }), /stress must be one of/);
});

// ---- version history ---------------------------------------------------------------

test("history: every save is kept; outside changes too; undo walks back through restores", () => {
  const dir = mkdtempSync(join(tmpdir(), "lex-"));
  const path = join(dir, "d.json");
  writeFileSync(path, readFileSync(new URL("./fixtures/language.json", import.meta.url)));
  const lex = loadDictionary(path);
  lex.addWord({ stem: "pamo", pos: "noun", pattern: "noun_a" });
  saveDictionary(lex, path);                            // records the original, then the new version
  let v = listVersions(path);
  assert.equal(v.length, 2);
  assert.ok(v[0]!.time > v[1]!.time, "newest first");
  assert.equal(recordVersion(path), null, "unchanged file: nothing new");
  writeFileSync(path, readFileSync(path, "utf8").replace('"pamo"', '"pamu"')); // an outside edit
  lex.addWord({ stem: "sora", pos: "noun", pattern: "noun_a" });
  saveDictionary(lex, path);                            // keeps the outside edit as a version first
  v = listVersions(path);
  assert.equal(v.length, 4);
  assert.match(readVersion(path, v[1]!.id), /"pamu"/);

  // Undo = the version before the current one; after restoring, undo keeps going back.
  assert.equal(undoTarget(v)!.id, v[1]!.id);
  saveDictionary(Lexicon.fromJSON(readVersion(path, v[1]!.id)), path, { force: true, restoredFrom: v[1]!.id });
  const after = listVersions(path);
  assert.equal(after[0]!.restoredFrom, v[1]!.id);
  assert.equal(undoTarget(after)!.id, v[2]!.id);
  assert.equal(undoTarget([]), undefined);
  saveDictionary(lex, join(dir, "plain.json"), { force: true, history: false });
  assert.deepEqual(listVersions(join(dir, "plain.json")), []);
});

test("history: change summaries", () => {
  const a = language();
  const lex = new Lexicon(a);
  lex.addWord({ stem: "pamo", pos: "noun", pattern: "noun_a", gloss: "rain" });
  lex.removeWhere("vor", "noun");
  lex.renamePattern("noun_b", "decl_2");
  lex.replaceGrammar(grammar.addValue(lex.toJSON(), "case", "ess", "loc"));
  const changes = describeChanges(new Lexicon(a).toJSON(), lex.toJSON());
  assert.ok(changes.includes("added lexeme pamo “rain”"), changes.join(" / "));
  assert.ok(changes.includes("removed lexeme vor “mother”"));
  assert.ok(changes.includes("renamed class noun_b → decl_2"));
  assert.ok(changes.includes("changed feature case"));
  assert.deepEqual(describeChanges(a, a), []);
});

// ---- the test language (examples/stress.json) ------------------------------------------

const stress = (): DictionaryFile => JSON.parse(readFileSync(new URL("../examples/stress.json", import.meta.url), "utf8"));
const allForms = (lex: Lexicon) => lex.words.map((w) => `${w.label}: ${lex.paradigm(w.id).map((c) => c.forms.join("/")).join(" ")}`);

test("stress language: loads, with the forms its tricky parts should give", () => {
  const lex = new Lexicon(stress());
  assert.equal(lex.words.length, 16);
  const cells = Object.fromEntries(lex.patternNames.map((n) => [n, lex.getPattern(n)!.cells.length]));
  assert.deepEqual(cells, { noun_a: 12, noun_b: 12, noun_c: 12, noun_d: 12, adj_a: 24, verb_a: 33, verb_b: 33, adverb: 2 });
  const form = (stem: string, gloss: string, key: string) => {
    const w = lex.words.find((x) => x.stem === stem && x.gloss === gloss)!;
    return lex.paradigm(w.id).find((c) => c.key === key)!;
  };
  assert.deepEqual(form("tal", "stone", "number=sg|case=gen").forms, ["tals", "talsi"]);            // variant override
  assert.equal(form("tal", "stone", "number=pl|case=loc").status, "missing");                       // null override
  assert.deepEqual(form("dana", "house", "number=sg|case=gen").forms, ["danez"]);                   // derived stem + override
  assert.deepEqual(form("vesa", "bird", "number=sg|case=gen").forms, ["visez"]);                    // supplied stem + epenthesis
  assert.deepEqual(form("kono", "seed", "number=sg|case=acc").forms, ["konon", "konom"]);           // variant endings
  assert.equal(form("mira", "river", "number=du|case=nom").merged, true);                           // class merge
  assert.equal(form("lom", "rain", "number=du|case=nom").merged, false);                            // ...cancelled by the word
  const fut = form("pen", "walk", "tense=fut|person=1|number=du|clusivity=excl");
  assert.deepEqual([fut.merged, fut.canonical, fut.forms], [true, "tense=pres|person=1|number=du|clusivity=excl", ["mkapen"]]); // language merge, prefix
  assert.deepEqual(form("dor", "see", "tense=fut|person=3|number=sg").forms, ["dornu"]);            // ...cancelled by the class
  assert.deepEqual(form("kal", "tall", "gender=f|number=du|case=nom").forms, ["kalari"]);           // "*" fallback ending
  assert.deepEqual(form("lum", "slowly", "form=comparative").forms, ["lumai"]);                     // whole-form class, bare override
  assert.equal(lex.toJSON().words[0]!.note, "kept on save");
  // The language-wide "future = present" moved into the base verb class; verb_b still cancels it.
  assert.equal(lex.toJSON().merge, undefined);
  assert.deepEqual(lex.patternDef("verb_a")!.merge, { tense: { fut: "pres" } });
  assert.equal(lex.patternDef("noun_a")!.merge, undefined, "only classes whose part of speech has the feature");

  assert.equal(lex.findCollisions().length, 12);                                                    // deliberate homographs
  const spelling = lex.spellingProblems();
  assert.equal(spelling.length, 12);
  assert.ok(spelling.every((p) => p.word.startsWith("hapo") && p.problems[0]!.rule === 4));       // the ⟨h⟩ rule
  assert.equal(lex.orthography.transcribe("ngalo").ipa, "/ˈŋɑ.lo/");
  assert.deepEqual(lex.orthography.check("ața"), []);                                                // weak ț before a vowel
  assert.equal(lex.orthography.check("aț")[0]!.rule, 0);                                             // weak consonant last
});

test("stress language: renaming every value and feature and back changes nothing", () => {
  const original = new Lexicon(stress());
  const before = original.toJSON();
  const formsBefore = allForms(original);
  let f = before;
  for (const [feature, def] of Object.entries(before.features!)) {
    for (const v of def.values) f = grammar.renameValue(f, feature, v, `${v}X`);
    f = grammar.renameFeature(f, feature, `${feature}Y`);
  }
  const renamed = new Lexicon(f);                       // still valid with every name changed
  assert.equal(renamed.findCollisions().length, 12);
  assert.equal(allForms(renamed).join("|").replaceAll(/X|Y/g, ""), formsBefore.join("|"), "same forms under new names");
  for (const [feature, def] of Object.entries(before.features!)) {
    f = grammar.renameFeature(f, `${feature}Y`, feature);
    for (const v of def.values) f = grammar.renameValue(f, feature, `${v}X`, v);
  }
  assert.deepEqual(f, before);
  const lex = new Lexicon(stress());
  lex.replaceGrammar(f);
  assert.deepEqual(allForms(lex), formsBefore);
});

test("stress language: grammar edits on awkward classes", () => {
  const lex = new Lexicon(stress());
  // A new case copies the genitive's endings, including a class's override; stem selection is not copied.
  lex.replaceGrammar(grammar.addValue(lex.toJSON(), "case", "dat", "gen"));
  const dana = lex.find("dana")[0]!;
  assert.deepEqual(lex.paradigm(dana.id).find((c) => c.key === "number=sg|case=dat")!.forms, ["danaz"]);
  // Overrides follow a renamed feature only when they refer to an unnamed slot named after it.
  const g = lex.toJSON();
  g.patterns.adj_b = { extends: "adj_a", affix_overrides: { case: { acc: "m" } } };
  const r = grammar.renameFeature(g, "case", "kase");
  assert.deepEqual(Object.keys(r.patterns.adj_b!.affix_overrides!), ["kase"]);   // adj_a's slot is unnamed
  assert.deepEqual(Object.keys(r.patterns.noun_c!.affix_overrides!), ["case"]);  // noun_a's slot is named "case"
  new Lexicon(r);
  // A feature inside a combined slot can't simply be dropped.
  assert.throws(() => grammar.removeParadigmFeature(lex.toJSON(), "verb", "clusivity"), /combines person \+ number \+ clusivity/);
  // Removing the dual removes its merges and endings everywhere, even the word-level cancel.
  lex.replaceGrammar(grammar.removeValue(lex.toJSON(), "number", "du"));
  const f = lex.toJSON();
  assert.equal(f.patterns.noun_b!.merge, undefined);
  assert.equal(f.words.find((w) => w.stem === "lom")!.merge, undefined);
  assert.ok(!("1.du.incl" in f.patterns.verb_a!.slots![0]!.affix));
  assert.equal(lex.getPattern("verb_a")!.cells.length, 3 * 7); // per tense: 1sg, 1pl incl/excl, 2sg, 2pl, 3sg, 3pl
});

// ---- packages (save and import in the browser) -------------------------------------

test("zip: round trip, stored and deflated entries, UTF-8 names, damage detected", async () => {
  const big = "abc".repeat(2000);
  const archive = await zip([{ name: "ţară/λέξη.json", data: big }, { name: "tiny", data: new Uint8Array([1, 2, 3]) }]);
  const back = await unzip(archive);
  assert.deepEqual(back.map((e) => e.name), ["ţară/λέξη.json", "tiny"]);
  assert.equal(new TextDecoder().decode(back[0]!.data), big);
  assert.deepEqual([...back[1]!.data], [1, 2, 3]);
  assert.ok(archive.length < big.length / 10, "compressible data is deflated");
  const damaged = archive.slice();
  damaged[60] = damaged[60]! ^ 0xff;
  await assert.rejects(unzip(damaged));
  await assert.rejects(unzip(new TextEncoder().encode("not a zip")), /not a ZIP archive/);
});

test("package: a language as one JSON file per part, with its history, in a ZIP", async () => {
  const lex = new Lexicon(stress());
  lex.setProperty("name", "Stress test");
  lex.setProperty("notes", "kept in language.json");
  const text = lex.serialize();
  const versions = toChain([
    { id: "b", time: "2026-01-02T00:00:00.000Z", restoredFrom: "a", text },
    { id: "a", time: "2026-01-01T00:00:00.000Z", text: JSON.stringify(stress()) },
  ]);
  assert.deepEqual(versions.map((v) => [v.id, v.text !== undefined]), [["b", true], ["a", false]]); // the older one as a delta
  const archive = await packLanguage({ name: "Stress test", text, versions });
  const entries = await unzip(archive);
  assert.deepEqual(entries.map((e) => e.name), [
    "Stress-test/language.json", "Stress-test/alphabet.json", "Stress-test/spelling.json", "Stress-test/grammar.json",
    "Stress-test/paradigms.json", "Stress-test/lexemes.json",
    "Stress-test/history/index.json", "Stress-test/history/b.json", "Stress-test/history/a.delta.json",
  ]);
  const part = (n: string) => JSON.parse(new TextDecoder().decode(entries.find((e) => e.name === `Stress-test/${n}.json`)!.data));
  assert.deepEqual(part("language"), { format: "lingbat", version: 4, name: "Stress test", description: stress().description, notes: "kept in language.json" });
  assert.equal(Object.keys(part("alphabet").letters).length, 25);
  assert.equal(part("alphabet").stress, "latin");
  assert.equal(part("spelling").rules.length, 5);
  assert.deepEqual(Object.keys(part("grammar")), ["features", "parts_of_speech"]);
  assert.deepEqual(part("grammar").parts_of_speech.noun, { inflected: ["number", "case"], intrinsic: ["gender"] });
  assert.deepEqual(Object.keys(part("paradigms").inflection_classes), Object.keys(stress().patterns));
  assert.equal(part("lexemes").lexemes.length, 16);
  assert.deepEqual(Object.keys(part("history/b")), ["language", "alphabet", "spelling", "grammar", "paradigms", "lexemes"]);
  const older = part("history/a.delta");                                                          // only what differs, by part
  assert.deepEqual(older.keys.language, { keys: { name: null, notes: null } });

  // Splitting and joining loses nothing.
  const back = await unpackLanguage(archive, "whatever.zip");
  assert.equal(back.name, "Stress test");
  assert.deepEqual(new Lexicon(JSON.parse(back.text)).toJSON(), lex.toJSON());
  assert.deepEqual(back.versions.map((v) => [v.id, v.restoredFrom]), [["b", "a"], ["a", undefined]]);
  assert.deepEqual(new Lexicon(JSON.parse(versionText(back.versions, "a")!)).toJSON(), new Lexicon(stress()).toJSON());
  assert.deepEqual(joinDictionary(splitDictionary(lex.toJSON())), lex.toJSON());

  // Missing parts are empty; extra files are reported; ZIPs from the previous version still open.
  const minimal = await zip([{ name: "x/language.json", data: '{"name":"X"}' }, { name: "x/lexemes.json", data: '{"lexemes":[]}' }, { name: "x/notes.md", data: "hi" }]);
  const m = await unpackLanguage(minimal, "x.zip");
  assert.deepEqual([m.name, m.ignored], ["X", ["x/notes.md"]]);
  new Lexicon(JSON.parse(m.text));
  const legacy = await zip([{ name: "old/language.json", data: JSON.stringify({ ...stress(), name: "Old" }) }]);
  assert.equal(new Lexicon(JSON.parse((await unpackLanguage(legacy, "old.zip")).text)).words.length, 16);

  // Only ZIPs; mistakes name the file.
  await assert.rejects(unpackLanguage(new TextEncoder().encode(JSON.stringify(stress())), "stress.json"), /not a ZIP file/);
  await assert.rejects(unpackLanguage(await zip([{ name: "a.txt", data: "x" }]), "a.zip"), /no language.json/);
  await assert.rejects(unpackLanguage(await zip([{ name: "y/language.json", data: "{}" }, { name: "y/lexemes.json", data: '{"lexemes":{}}' }]), "y.zip"), /lexemes.json: "lexemes" must be a list/);
  await assert.rejects(unpackLanguage(await zip([{ name: "y/language.json", data: "{" }]), "y.zip"), /language.json is not valid JSON/);
  await assert.rejects(unpackLanguage(await zip([{ name: "y/language.json", data: '{"format":"lingbat","version":9}' }]), "y.zip"), /newer version/);
  assert.equal(slug("  Mi lengua: “nueva” "), "Mi-lengua-“nueva”");
});

// ---- statistics ---------------------------------------------------------------

test("statistics: letters, multigraphs and syncretism", () => {
  const lex = new Lexicon({
    format_version: 2,
    orthography: { multigraphs: ["ng"] },
    patterns: { n: { pos: "noun", forms: { sg: "", pl: "a" } } },
    words: [
      { stem: "Nga", pos: "noun", pattern: "n" },
      { stem: "éng", pos: "noun", pattern: "n", overrides: { pl: "éng" } },
    ],
  });
  const s = statistics(lex);
  assert.deepEqual(s.alphabet, ["a", "é", "ng"]);
  assert.equal(s.letters.find((r) => r.letter === "ng")!.count, 2);
  assert.equal(s.length.max, 2);
  const row = s.lexicon.syncretism.find((r) => r.contrast === "n · form: sg = pl")!;
  assert.deepEqual([row.always, row.partly, row.words], [1, 0, 2]);
  assert.equal(statistics(lex, { pos: "verb" }).strings_analysed, 0);
});

// ---- a natural language: a subset of Spanish (examples/spanish.json) ------------------------

const spanish = (): DictionaryFile => JSON.parse(readFileSync(new URL("../examples/spanish.json", import.meta.url), "utf8"));

test("spanish sample: nouns, adjectives and verbs give the real forms", () => {
  const lex = new Lexicon(spanish());
  const form = (stem: string, pos: string, key: string) => {
    const w = lex.words.find((x) => x.stem === stem && x.pos === pos)!;
    return lex.paradigm(w.id).find((c) => c.key === key)!.forms.join("/");
  };
  const pl = (stem: string) => form(stem, "noun", "number=pl");
  assert.deepEqual(["casa", "papel", "luz", "canción", "crisis", "joven"].map(pl), ["casas", "papeles", "luces", "canciones", "crisis", "jóvenes"]);
  assert.deepEqual(["gender=m|number=sg", "gender=f|number=sg", "gender=m|number=pl", "gender=f|number=pl"].map((k) => form("buen", "adjective", k)),
    ["bueno", "buena", "buenos", "buenas"]);
  assert.deepEqual([form("verde", "adjective", "gender=f|number=pl"), form("feliz", "adjective", "gender=m|number=pl")], ["verdes", "felices"]);
  const v = (stem: string, tm: string, p: string, n: string) => form(stem, "verb", `tense_mood=${tm}|person=${p}|verb_number=${n}`);
  assert.equal(v("habl", "pres", "1", "pl"), "hablamos");
  assert.equal(v("busc", "pret", "1", "sg"), "busqué");                                      // c → qu before e
  assert.equal(v("lleg", "subj", "3", "sg"), "llegue");                                      // g → gu
  assert.equal(v("empez", "pret", "1", "sg"), "empecé");                                     // z → c
  assert.deepEqual([v("pens", "pres", "1", "sg"), v("pens", "pres", "1", "pl")], ["pienso", "pensamos"]); // stressed stem only
  assert.equal(v("empez", "subj", "3", "pl"), "empiecen");                                   // stem change and spelling change
  assert.equal(v("mov", "subj", "1", "sg"), "mueva");
  assert.deepEqual([v("viv", "pres", "1", "pl"), v("viv", "fut", "3", "sg"), v("viv", "impf", "1", "sg")], ["vivimos", "vivirá", "vivía"]);
  assert.equal(v("habl", "subj_impf", "1", "sg"), "hablara/hablase");                       // variants
  assert.equal(form("habl", "verb", "tense_mood=part|participle_gender=f|verb_number=pl"), "habladas");
  assert.equal(form("escrib", "verb", "tense_mood=part|participle_gender=m|verb_number=sg"), "escrito");
  assert.equal(form("viv", "verb", "tense_mood=ger"), "viviendo");

  assert.equal(lex.intrinsicValues(lex.words.find((w) => w.stem === "mano")!.id).gender, "f");
  assert.equal(lex.spellingProblems().length, 0);
  const clashes = lex.findCollisions();                                                      // only the real homograph bajo/baja/bajas
  assert.deepEqual(clashes.map((c) => c.key).sort(), ["baja", "bajas", "bajo"]);
  assert.equal(lex.orthography.transcribe("hombre").ipa.includes("h"), false);              // silent h
  assert.ok(lex.orthography.transcribe("canción").ipa.includes("θjon"));                     // ció is one syllable
});

test("history as differences: deltas, chains and checkpoints", () => {
  const a = { name: "x", words: [{ stem: "a" }, { stem: "b" }, { stem: "c" }], patterns: { p: { slots: [] } } };
  const b = { name: "x", words: [{ stem: "a" }, { stem: "B", note: "n" }, { stem: "c" }, { stem: "d" }], patterns: { p: { slots: [] }, q: {} } };
  for (const [x, y] of [[a, b], [b, a], [a, { ...a, words: [] }], [{ ...a, words: [] }, a], [a, { ...a, words: [{ stem: "z" }, ...a.words.slice(1), { stem: "y" }] }]]) {
    assert.deepEqual(applyDelta(x, diff(x, y)!), y);
  }
  assert.equal(diff(a, structuredClone(a)), null);
  // Random edits to lists (insertions, removals, changes, moves) always round-trip.
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
  for (let round = 0; round < 300; round++) {
    const x = Array.from({ length: rnd(30) }, (_, i) => ({ stem: `s${i % 7}`, n: rnd(3) }));
    const y: unknown[] = structuredClone(x);
    for (let e = rnd(8); e > 0; e--) {
      const op = rnd(4);
      if (op === 0) y.splice(rnd(y.length + 1), 0, { stem: `new${rnd(5)}` });
      else if (op === 1 && y.length) y.splice(rnd(y.length), 1 + rnd(3));
      else if (op === 2 && y.length) (y[rnd(y.length)] as { n: number }).n = 9;
      else if (y.length) y.push(y.splice(rnd(y.length), 1)[0]);
    }
    const d = diff({ words: x }, { words: y });
    assert.deepEqual(d ? applyDelta({ words: x }, d) : { words: x }, { words: y }, `round ${round}`);
  }
  // Adding one lexeme stores just that lexeme.
  const big = { words: Array.from({ length: 2000 }, (_, i) => ({ stem: `s${i}`, gloss: `g${i}` })) };
  const more = { words: [...big.words.slice(0, 1000), { stem: "new" }, ...big.words.slice(1000)] };
  assert.ok(JSON.stringify(diff(big, more)).length < 60);
  assert.ok(JSON.stringify(diff(more, big)).length < 60);
  const edited = { words: big.words.map((w, i) => (i === 7 ? { ...w, gloss: "seven" } : w)) };
  assert.deepEqual(diff(big, edited), { keys: { words: { items: [[7, { keys: { gloss: { set: "seven" } } }]] } } });

  // A chain of 130 versions: newest whole, a whole one every CHECKPOINT, the rest deltas.
  let chain: ChainVersion[] = [];
  const texts: string[] = [];
  for (let i = 0; i < 130; i++) {
    const t = JSON.stringify({ words: Array.from({ length: 50 + i }, (_, j) => ({ stem: `w${j}`, gloss: j === i % 50 ? `v${i}` : "" })) }, null, 2) + "\n";
    texts.unshift(t);
    chain = pushVersion(chain, { id: `v${String(i).padStart(3, "0")}`, time: new Date(i * 1000).toISOString(), text: t }, 120);
  }
  assert.equal(chain.length, 120);                                     // the oldest dropped
  assert.equal(chain[0]!.text, texts[0]);
  const whole = chain.flatMap((v, i) => (v.text !== undefined ? [i] : []));
  assert.ok(whole.length >= 3 && whole.length <= 4, `whole at ${whole}`);
  assert.ok(whole.every((w, i) => i === 0 || w - whole[i - 1]! <= CHECKPOINT));
  const files = readChain(chain);
  files.forEach((v, i) => assert.deepEqual(v.file, JSON.parse(texts[i]!), v.id));
  assert.deepEqual(JSON.parse(versionText(chain, "v040")!), JSON.parse(texts[129 - 40]!));
  const size = (c: ChainVersion[]) => JSON.stringify(c).length;
  assert.ok(size(chain) < texts.slice(0, 120).join("").length / 10, "much smaller than whole copies");
  // A chain made in one go reads the same.
  const again = toChain(texts.slice(0, 120).map((t, i) => ({ id: chain[i]!.id, time: chain[i]!.time, text: t })));
  readChain(again).forEach((v, i) => assert.deepEqual(v.file, files[i]!.file));
});

test("deferred forms: the same lexicon, worked out later", () => {
  for (const file of [stress(), spanish()]) {
    const eager = new Lexicon(file);
    const lazy = new Lexicon(file, { deferForms: true });
    assert.equal(lazy.pendingForms, eager.words.length);
    const w = lazy.words[3]!;
    assert.deepEqual(lazy.paradigm(w.id), eager.paradigm(w.id));        // one lexeme on demand
    assert.equal(lazy.pendingForms, eager.words.length - 1);
    assert.equal(lazy.workOnForms(5), eager.words.length - 6);
    assert.deepEqual(lazy.collisionsOf(w.id), eager.collisionsOf(w.id)); // anything needing all forms finishes them
    assert.equal(lazy.pendingForms, 0);
    assert.deepEqual(lazy.findCollisions(), eager.findCollisions());
    assert.deepEqual(eager.collisionsOf(w.id), eager.findCollisions().filter((c) => c.occurrences.some((o) => o.wordId === w.id)));
  }
  // Changes work before the forms are finished; removing an unfinished lexeme too.
  const lazy = new Lexicon(spanish(), { deferForms: true });
  const casa = lazy.find("casa")[0]!;
  assert.equal(lazy.removeWord(casa.id), true);
  const habl = lazy.find("habl")[0]!;
  lazy.updateWord(habl.id, { ...habl.def, gloss: "talk" });
  assert.deepEqual([...new Set(lazy.lookup("hablamos").map((o) => o.wordId))], [habl.id]); // present and preterite
  assert.equal(lazy.words.length, 31);
  // A mistake only the forms show is reported when they are worked out, naming the lexeme.
  const bad = spanish();
  bad.words.push({ stem: "crisis", pos: "noun", pattern: "noun invariable", gloss: "x", overrides: { "number=pl": "crises" } });
  assert.throws(() => new Lexicon(bad), /applies to no form/);
  const late = new Lexicon(bad, { deferForms: true });
  assert.throws(() => late.findCollisions(), /lexeme crisis .*applies to no form/);
  // Importing (web/files.js checkLanguage): a deferred load saves the same text without
  // working out the forms, and working them out a few at a time finds the same mistakes.
  const quick = new Lexicon(stress(), { deferForms: true });
  assert.equal(quick.serialize(), new Lexicon(stress()).serialize());
  assert.equal(quick.pendingForms, quick.wordCount);
  const stepped = new Lexicon(bad, { deferForms: true });
  assert.throws(() => { while (stepped.workOnForms(25)); }, /lexeme crisis .*applies to no form/);
});

test("collision index kept up to date matches one built from scratch", () => {
  const lex = new Lexicon(spanish(), { deferForms: true });
  // Collisions and prefix lookups described by lexeme and cell (ids differ between lexicons).
  const shape = (l: Lexicon) => ({
    collisions: l.findCollisions().map((c) => `${c.key}: ${c.occurrences.map((o) => `${o.word}/${o.cell}`).sort().join(" ")}`),
    count: l.collisionCount,
    colliding: [...l.collidingWordIds()].map((id) => l.getWord(id)!.label).sort(),
    prefix: ["ha", "bu", "pie", "z", ""].map((p) => l.lookupPrefix(p, 50).map((o) => `${o.surface}/${o.word}/${o.cell}`).join(",")),
  });
  const check = (step: string) => assert.deepEqual(shape(lex), shape(new Lexicon(lex.toJSON())), step);
  let seed = 3;
  const rnd = (n: number) => Math.floor(((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648) * n);
  check("start");
  const ops = new Set<number>();
  for (let i = 0; i < 60; i++) {
    const words = lex.words;
    const w = words[rnd(words.length)]!;
    const op = rnd(6);
    ops.add(op);
    switch (op) {
      case 0: lex.addWord({ ...w.def, stem: ["baj", "habl", "cas", "pens", "com"][rnd(5)]!, gloss: `g${i}` }, { allowCollisions: true }); break;
      case 1: lex.updateWord(w.id, { ...w.def, stem: ["baj", "habl", "viv", "buen"][rnd(4)]! }, { allowCollisions: true }); break;
      case 2: lex.removeWord(w.id); break;
      case 3: {
        const def = lex.patternDef("verb -ar")!;
        const slot = structuredClone(def.slots![0]!);
        (slot.affix as Record<string, unknown>)["pres.1.sg"] = ["o", "a", "e"][rnd(3)];
        lex.updatePattern("verb -ar", { ...def, slots: [slot] }, { allowCollisions: true });
        break;
      }
      case 4: lex.setOrthography({ ...lex.toJSON().orthography, case_sensitive: rnd(2) === 0 }); break;
      case 5: {
        const file = lex.toJSON();
        lex.replaceGrammar(grammar.renameValue(file, "number", file.features!.number!.values[1]!, `pl${i}`), { allowCollisions: true });
        break;
      }
    }
    check(`step ${i}`);
  }
  assert.equal(ops.size, 6, "every kind of change was tried");
});

test("stepwise checks: same result a little at a time, collisions as they come, refused when stale", () => {
  const verbAr = (lex: Lexicon, ending: string) => {
    const def = lex.patternDef("verb -ar")!;
    const slot = structuredClone(def.slots![0]!);
    (slot.affix as Record<string, unknown>)["pres.1.sg"] = ending;
    return { ...def, slots: [slot] };
  };
  // A noun "hablito": giving the -ar verbs' 1st person singular the ending -ito makes hablar's hablito.
  const file = spanish();
  file.words.push({ stem: "hablito", pos: "noun", pattern: "noun -s", gloss: "little talk", intrinsic: { gender: "m" } });
  for (let i = 0; i < 100; i++) file.words.push({ stem: `cant${"aeiou"[i % 5]}${i}`, pos: "verb", pattern: "verb -ar", gloss: `sing ${i}` });
  const lex = new Lexicon(file);
  const def = verbAr(lex, "ito");
  const expected = lex.checkPattern("verb -ar", def);
  assert.ok(expected.length > 0);
  const check = lex.checkPatternStepwise("verb -ar", def);
  const counts: number[] = [];
  let steps = 0;
  while (!check.step(0)) { counts.push(check.collisions.length); steps++; }
  assert.ok(steps > 3, "it took several steps");
  assert.ok(counts.every((n, i) => i === 0 || n >= counts[i - 1]!), "collisions so far only grow");
  assert.equal(check.progress.done, check.progress.total);
  assert.deepEqual(check.collisions, expected);
  assert.throws(() => check.apply(), CollisionError);
  const other = new Lexicon(file);
  other.updatePattern("verb -ar", def, { allowCollisions: true });
  assert.deepEqual(check.apply({ allowCollisions: true }), expected);
  assert.deepEqual(lex.toJSON(), other.toJSON());
  assert.deepEqual(lex.findCollisions(), other.findCollisions());

  // A check is refused once the language changed under it.
  const stale = lex.checkPatternStepwise("verb -ar", verbAr(lex, "o"));
  stale.step(0);
  lex.setProperty("description", "changed");
  assert.equal(stale.step(), true);
  assert.match(stale.error!.message, /changed/);
  assert.throws(() => stale.apply(), /changed/);
  // A mistake shows as the check's error.
  const broken = lex.checkPatternStepwise("verb -ar", { ...lex.patternDef("verb -ar")!, slots: [] });
  assert.throws(() => broken.finish(), /./);

  // Grammar: the same, compared with replaceGrammar.
  const g = grammar.renameValue(lex.toJSON(), "number", "pl", "plural");
  const gc = lex.checkGrammarStepwise(g);
  while (!gc.step(0)) { /* a little at a time */ }
  assert.equal(gc.error, null);
  const viaReplace = new Lexicon(lex.toJSON());
  viaReplace.replaceGrammar(g);
  gc.apply();
  assert.deepEqual(lex.toJSON(), viaReplace.toJSON());
  assert.deepEqual(lex.findCollisions(), viaReplace.findCollisions());
  // A deferred lexicon finishes its forms as part of the check.
  const lazy = new Lexicon(file, { deferForms: true });
  const lc = lazy.checkPatternStepwise("verb -ar", def);
  lc.step(0);
  assert.ok(lazy.pendingForms > 0, "forms are finished a little at a time too");
  assert.deepEqual(lc.finish().collisions, expected);
});

test("lexemes and settings are copies: changing them changes nothing", () => {
  const lex = new Lexicon(spanish());
  const before = lex.serialize();
  assert.equal(before, JSON.stringify(lex.toJSON(), null, 2) + "\n");
  const word = lex.words[0]!;
  word.def.stem = "changed";
  assert.equal(word.def.stem, "changed"); // one copy per view
  assert.equal(lex.words[0]!.def.stem, lex.words[0]!.stem);
  const settings = lex.settings();
  assert.equal("words" in settings, false);
  settings.patterns[lex.patternNames[0]!]!.description = "changed";
  const { words: _w, ...rest } = lex.toJSON();
  assert.deepEqual(rest, lex.settings());
  assert.equal(lex.serialize(), before);
});

test("statistics a little at a time: the same result, stopped when the language changes", () => {
  const lex = new Lexicon(spanish(), { deferForms: true });
  for (const source of ["stems", "forms"] as const) {
    const job = statisticsStepwise(lex, { source, top: 5 });
    while (!job.step(0));
    assert.deepEqual(job.result, statistics(new Lexicon(spanish()), { source, top: 5 }));
  }
  const stale = statisticsStepwise(lex);
  stale.step(0);
  lex.removeWord(lex.words[0]!.id);
  assert.throws(() => stale.finish(), /changed/);
});

// ---- search and kinds of form -------------------------------------------------

test("search covers classes, features, letters, spelling and the language itself", () => {
  const lex = new Lexicon(spanish());
  const find = (q: string) => searchSettings(lex.settings(), lex.orthography, q).map((h) => `${h.area} ${h.name}`);
  assert.ok(find("ESPAÑOL").includes("language Español (sample)"));
  assert.ok(find("front vowel").includes("letterClass front vowel"));
  assert.ok(find("before e and i").some((h) => h.startsWith("rule ⟨z⟩")));
  assert.ok(find("tʃ").includes("letter ch"));
  assert.ok(find("participle_g").includes("feature participle_gender"));
  assert.ok(find("subj_impf").includes("feature tense_mood"));
  assert.ok(find("adjectiv").includes("pos adjective"));
  assert.ok(find("second conjugation").includes("class verb -er"));
  assert.ok(find("ábamos").includes("class verb -ar"));
  assert.deepEqual(find("qqqq"), []);
  assert.deepEqual(find("  "), []);
});

test("search finds lexemes by note as well as stem and gloss", () => {
  const lex = new Lexicon(spanish());
  assert.deepEqual(lex.searchWords("feminine although").map((r) => [r.word.stem, r.match?.split(":")[0]]), [["mano", "note"]]);
  assert.deepEqual(lex.searchWords("house").map((r) => [r.word.stem, r.match]), [["casa", undefined]]);
});

test("forms are grouped into kinds when one feature decides which others apply", () => {
  const lex = new Lexicon(spanish());
  const groupsOf = (stem: string) => {
    const w = lex.find(stem)[0]!;
    const p = lex.getPattern(w.pattern)!;
    const cells = lex.paradigm(w.id);
    const groups = groupCells(p.space, p.order, cells);
    assert.equal(groups.reduce((n, g) => n + g.cells.length, 0), cells.length);
    return groups.map((g) => g.by?.values.join(",") ?? null);
  };
  assert.deepEqual(groupsOf("habl"), ["inf,ger", "part", "pres,pret,impf,fut,cond,subj,subj_impf"]);
  assert.deepEqual(groupsOf("casa"), [null]);
});

test("categories are labelled for people on the page, and left as typed elsewhere", () => {
  assert.equal(labelSpec("number=sg|case=gen,dat"), "number sg, case gen or dat");
  assert.equal(labelSpec("tense_mood=subj_impf|person=1"), "tense mood subj impf, person 1");
  assert.equal(labelSpec("form=past"), "past");
  assert.equal(labelSpec("past_participle"), "past participle");
  for (const lex of [new Lexicon(spanish()), new Lexicon(read("language.json"))]) {
    const stats = statistics(lex, { source: "forms" });
    assert.doesNotMatch(formatStatistics(stats, { labels: true }).split("=== Lexicon structure ===")[1]!, /\w=\w|\w_\w.*→/);
    assert.equal(formatStatistics(stats), formatStatistics(stats, { labels: false }));
  }
});
