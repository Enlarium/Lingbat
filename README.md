# Lingbat

Lingbat is a workbench for designing the inflection of a constructed language.
You define its alphabet, features and parts of speech, and its inflection
classes. Each lexeme's forms are then generated from feature-based paradigms
(case × number × …). Declared merges (e.g. dual = plural) are kept apart from
accidental look-alikes. Lingbat reports forms shared by different lexemes,
checks spelling rules, shows pronunciations, and produces distributional
statistics. It runs as a static website (languages stay in the browser and are
saved as ZIP files) and as a command-line tool.

TypeScript port of `inflection_dict.py`. It reads that version's files.

## Quick start

Needs Node 22.18 or later, which runs `.ts` files directly, so there is no build step.

```sh
npm install                      # typescript + @types/node, for typecheck/build only
node src/node/cli.ts examples/stress.json info                # the test language
node src/node/cli.ts examples/stress.json forms tal --filter "number=sg"
node src/node/cli.ts examples/stress.json check               # deliberate collisions: exit 1
node src/node/cli.ts examples/stress.json spelling            # deliberate spelling problems: exit 1
node src/node/cli.ts examples/stress.json ipa talkari ngalo
node src/node/cli.ts examples/spanish.json forms pens --filter "tense_mood=pres"   # a natural language
node src/node/cli.ts language/language.json alphabet linguistics.md --stress latin
node src/node/cli.ts language/language.json forms tel --filter "case=nom" --ipa
node src/node/cli.ts language/language.json export language.zip   # for File › Import in the page
npm test                         # 45 tests
npm run build                    # emits dist/ (JS + .d.ts)
```

Run `--help` for every command.

## Web interface

```sh
npm run site                 # build the website into site/: plain static files for any web host
node src/node/web.ts         # or try it locally: http://127.0.0.1:8080/  (--port N, --host ADDR)
```

**Publishing.** The live site runs on Cloudflare Workers as static assets,
configured in `wrangler.jsonc` (which serves `site/`). The Cloudflare build
settings:

| Setting | Value |
|---|---|
| Build command | `npm run site` |
| Deploy command | `npx wrangler deploy` |
| Non-production branch deploy command | `npx wrangler versions upload` |
| Build variable | `NODE_VERSION` = `24` (the build needs Node 22.18 or newer) |

Any other static host works too: upload the `site/` folder. Browser storage
belongs to one web address, so languages kept on one address (or on a preview
deployment) don't appear on another. Visitors move them with Save and Import.

**Where languages live.** Everything happens in the visitor's browser. Languages
are kept in the browser's own storage (IndexedDB) on their device, never on a
server. So the website is just static files: any static host works, in any
folder, with no server code and nothing to store. The local server
(`src/node/web.ts`) only serves those same files, for development.

**Examples.** The Open page lists example languages (`examples/spanish.json`,
copied into `site/examples/` by the build); opening one makes the visitor's own
copy. Which files are published is the `EXAMPLES` list in `src/node/site.ts`.
What natural languages still need is listed in `realistic-languages.md`.

The menu, in order:
- **File**: Open, New language and Import; Save and Duplicate act straight away.
- **Language**: Overview (with the name and description), Collisions, Statistics.
- **Alphabet**, **Spelling**, **Parts of Speech**, **Inflection Classes**.
- **Lexemes**, the landing page: a selected lexeme is shown read-only, and
  **Edit** turns the same page into the editor. Non-standard forms are set by
  clicking a form in its table, and stems have one field each.

The header has a search box for the whole language (lexemes, forms, letters,
spelling rules, parts of speech, features and classes; a result opens where it is
edited), plus **Save**, **Undo** and
**History**.

- **Open** lists the languages in this browser: open or delete them, and see when
  each was last saved to your computer.
- **New language** creates an empty one.
- **Import** takes a language `.zip` (and only that), checks it, and keeps it in
  this browser with its history.
- **Save** downloads the open language as `<name>.zip`, with one JSON file per
  part (below) and its version history. The Save button shows a dot while there
  are changes you haven't downloaded. Browsers can clear their storage, so Save
  is the real copy.
- **Duplicate** copies the open language, without its history, and opens the
  copy.
- **Language › Alphabet** adds, changes and deletes letters (spelling,
  pronunciation, consonant or vowel) and sets the stress rule. A Markdown table
  can still be imported in one go.

**The language ZIP.** One folder named after the language, holding:

| file | contents |
|---|---|
| `language.json` | `format`, `version`, `name`, `description`, and any other notes |
| `alphabet.json` | `letters` (letter → `ipa`, `class` and any other properties), `stress`, `hiatus_mark`, `case_sensitive` |
| `spelling.json` | `letter_classes`, `rules` |
| `grammar.json` | `features`, `parts_of_speech` (each with its `inflected` features, in order, and `intrinsic` ones) |
| `paradigms.json` | `inflection_classes` |
| `lexemes.json` | `lexemes` |
| `history/index.json` | saved versions, newest first: `[{ id, time, restoredFrom? }]` |
| `history/<id>.json` or `history/<id>.delta.json` | one version: whole (the six parts above), or only what differs from the next newer version in the index (see `src/delta.ts`); the newest, and every 50th, are whole |

Missing parts count as empty, and other files in the ZIP are reported and left
out. ZIPs saved before this layout (the whole dictionary in `language.json`)
still open. Inside the program a language is one dictionary (the "File format"
section below); `splitDictionary` and `joinDictionary` in `src/package.ts`
convert between the two.

Every change is kept in the browser at once, as a new version (the newest 300),
which Undo and History use. The open language is in the address (`?lang=…`), so
a reload reopens it. If two tabs edit the same language, the second to save is
told and chooses which version to keep.

The page browses words and their full paradigms, as a table (one feature down
the rows, the rest across the columns) or a list, filtered by any feature. It
adds and edits words with a live preview that marks forms identical to other
words' forms, looks up forms, lists collisions, and shows the statistics and
the language's features, paradigms and patterns. In the table, a merged form is
one cell spanning the cells it fills. When one feature's value decides which
other features apply (a verb's tense and mood), each kind of form (finite;
participles; infinitive and gerund) has its own table. Hovering over a form shows its IPA
pronunciation (when the dictionary has an alphabet; see below) and its cell. The page calls overrides "non-standard
forms"; they, merges and stems use the same syntax as the CLI options.

The **Classes** tab creates, edits, renames and deletes inflection classes
(patterns). It has fields for the name, the class it is based on (`extends`),
the part of speech and a description. Under Features, it has checkboxes for the
features the class doesn't inflect for (for example, pronouns that have one
form for every gender) and default intrinsic values. Merges are rows: "number
du uses the form of pl", everywhere or only when, say, case is genitive. Endings
are editable tables. In a class based on
another, an empty box keeps the inherited ending and ∅ means no ending. Anything
else (slots, stems, phonology) goes in the JSON box, which stays in step with
the fields. A preview generates a sample stem as you type. Saving regenerates
every word in the class and in the classes based on it, all or nothing. If the
change would make forms identical to other words' forms, you must confirm it. A
class can only be deleted when no word uses it and no class is based on it.
**Parts of speech** edits paradigms, features and values: add, remove and
reorder a part of speech's features, rename features, and add, rename or remove
values. A new value copies another value's endings. Every change is carried
through to ending keys, merges, non-standard forms, stem selection and
`applies_when` (`src/grammar.ts`). A sample word previews the result, and saving
is all-or-nothing (`Lexicon.replaceGrammar`).

The page runs the library itself in the browser (`npm run site` turns `src/*.ts`
into `site/lib/*.js`). The command line works on language `.zip` files (editing
them in place, with their history inside) and on single dictionary `.json` files
(history in a hidden folder next to each file). `lingbat FILE.json export
OUT.zip` turns the latter into a ZIP for the page.

## Layout

```
src/
  index.ts        browser-safe entry point (no Node imports): use this from a GUI
  types.ts        JSON file shapes, result types, errors
  features.ts     features, cells, specs ("case=gen,dat|number=pl"), merges
  patterns.ts     pattern inheritance, validation, form generation
  rules.ts        regex rules + conversion from the Python regex dialect
  orthography.ts  comparison keys, letter segmentation, IPA transcription and stress
  lexicon.ts      Lexicon: words, paradigms, collision index, add/update/remove, toJSON
  stats.ts        statistics() and formatStatistics()
  node/store.ts   loadDictionary / saveDictionary (atomic) / withDictionary
  input.ts        text syntax for overrides, merges and stems (CLI and web)
  alphabet.ts     reads the alphabet tables from a Markdown file
  spelling.ts     letter classes and spelling rules
  diff.ts         short descriptions of what changed between two versions of a file
  grammar.ts      edits to features, values and parts of speech, carried through the file
  node/cli.ts     command line
  zip.ts          minimal ZIP writer and reader (browser and Node)
  package.ts      a language as a .zip: one JSON file per part, plus its history
  versions.ts     saved versions as a chain of differences; undo (shared by page and CLI)
  delta.ts        differences between two JSON values (diff, applyDelta)
  node/web.ts     development server for the page (static files only)
  node/site.ts    builds the static website (npm run site)
  node/history.ts saved versions of a file (undo, restore)
web/              the web page (index.html, app.js, classes.js, pos.js, files.js, spelling.js, storage.js, style.css)
language/         language.json: the language being designed (see language.md, linguistics.md)
examples/         stress.json: a test language that exercises every feature (not a design);
                  spanish.json: a subset of Spanish, a natural-language test and the site's example
test/             node:test suite; fixtures/language.json is a fixed copy of the language file
```

## File format (version 2)

```jsonc
{
  "format_version": 2,
  "orthography": { "multigraphs": ["ng"], "case_sensitive": false },
  "features": {
    "number":      { "values": ["sg", "du", "pl"] },
    "case":        { "values": ["nom", "acc", "gen", "..."] },
    "poss_person": { "values": ["none", "1", "2", "3"] },
    "poss_number": { "values": ["sg", "du", "pl"], "applies_when": "poss_person=1,2,3" },
    "clusivity":   { "values": ["incl", "excl"],   "applies_when": "poss_person=1|poss_number=du,pl" }
  },
  "paradigms": { "noun": ["number", "case", "poss_person", "poss_number", "clusivity"] },   // inflected, in order
  "intrinsic": { "noun": ["gender"] },  // features a lexeme has one value of
  "patterns": { "...": { } },
  "words": [ { } ]
}
```

**Alphabet and pronunciation.** `orthography.graphemes` maps each grapheme to
`{ "ipa": "pːʲ", "class": "consonant" }` (or `"vowel"`; a consonant with `"ipa": ""`
is silent, like Spanish ⟨h⟩), and `orthography.stress`
picks a stress rule: `none` (default), `initial`, `final`, `penult` or `latin`
(disyllables on the first syllable, longer words on the penult if it is heavy,
otherwise the antepenult). Rather than writing graphemes by hand, import them
from a Markdown description of the language: File › Alphabet in the page, or
`alphabet FILE.md` in the CLI. Either reads every table with Graph and Phone
columns. A table under a heading containing "consonant" or "vowel" gives that
kind of letter, or a Class column can say so for each row. Other columns (e.g.
Transcribe) are kept with each letter; a Phone of `∅` or `-` makes a silent letter. HTML comments are skipped. Re-import
after editing the file: letter classes and spelling rules stay as they are.

A form is transcribed by matching graphemes longest first, so `pp̦` wins over
`pp` and `p`. The hiatus mark splits a would-be diphthong. It is
`orthography.hiatus_mark`, by default the diaeresis (`aë` is two vowels), or
`""` for none.
Leading consonants of a vowel grapheme (`ǎ` = /ʔhɑː/) go to the onset.
Syllables: one consonant between vowels starts the next syllable, and the rest
of a cluster closes the previous one. A geminate also adds a mora to the
previous syllable. Weight: a short vowel is 1 mora, a long vowel or diphthong 2,
and each coda consonant 1. Two or more morae is heavy. Letters outside the
alphabet appear as ⟨x⟩. Graphemes also count as single letters in the statistics.

**Spelling checks.** Letters outside the alphabet are always reported. Every
other rule belongs to the language and lives in its file, in two parts:

```jsonc
"letter_classes": {                       // named sets of letters ("letter", "consonant", "vowel" are built in)
  "weak consonant":  { "class": "consonant", "spelling": "\\u0326" },  // regex on the decomposed spelling
  "weak vowel":      { "class": "vowel", "spelling": "^[ɛꞁ]" },
  "breathing vowel": { "class": "vowel", "sound": "^ʔ?h" }             // regex on the IPA
},
"spelling_rules": [
  { "letters": "weak consonant", "followed_by": "vowel" },
  { "letters": ["weak vowel", "semiweak vowel"], "never": "final" },
  { "letters": "weak vowel", "not_preceded_by": "weak consonant" },
  { "letters": "breathing vowel", "only": "initial" },
  { "letters": { "graphemes": ["h"] }, "only": "medial", "message": "is only found inside words" }
]
```

A class (or a selector written in place) may give `class`, an explicit
`graphemes` list, a `spelling` regular expression and a `sound` regular
expression, and a letter must match all of them. A rule has `letters` (a class,
a list of classes, or a selector) and exactly one of these: `only` or `never`
(`initial`, `medial`, `final`), `followed_by`, `not_followed_by`, `preceded_by`
or `not_preceded_by` (letters). The message is generated from the class names
unless `message` is given. Language › Spelling edits classes and rules, shows
each class's members and how many forms break each rule as you type, and saves
all-or-nothing.

`spelling` (CLI) lists every form that breaks a rule. On the page, those forms
have a wavy underline (hover for the reason), and Language › Spelling lists them
all.

**Version history.** On the page, every change is kept as a version in the
browser with the language (the newest 300). **Undo** goes back one change at a
time, and **History** lists every version with a summary of what changed and a
Restore button. Restoring is itself kept as a version, so it can be undone. The
history is saved in the `.zip`, and importing it brings it back. Versions are kept
as differences (`src/versions.ts`): the newest, and every 50th, whole; the others
as the delta that turns the next newer version into them, so an edit costs about
100 bytes rather than a copy of the language. The CLI keeps a copy of each save in a
hidden folder next to the file (`.language.json.history/`), recording the
previous state first so changes made by other programs are kept too.

**Cells and specs.** A cell is one combination of feature values, written
`number=du|case=gen|poss_person=none`. A feature whose `applies_when` fails is
simply absent from the cell. That is how clusivity only exists for 1st-person
dual/plural possessors. A spec is a partial cell, and may list several values:
`case=gen,dat|number=pl`.

**Patterns** come in two styles:

- `forms`: named forms with first-match rule lists, as in the Python version.
  `"s"` appends; `{"match": "y$", "replace": "ies"}` substitutes.
- `slots`: needs `pos` and a paradigm. Each slot picks an affix by its
  features' values, joined with "." (`"1.du.incl"`). `"*"` is a fallback, and a
  list gives variants. Slots are joined in order around the stem (`"position":
  "prefix"` puts a slot before it). Then the `phonology` rules run: every rule,
  in order, everywhere it matches. During phonology, morphemes are separated by
  `boundary` (default `+`), which is removed afterwards, so rules can refer to
  morpheme edges.

Other pattern keys:

| key | meaning |
|---|---|
| `extends` | inherit from another pattern; `merge`, `stems`, `forms`, `affix_overrides` combine, the rest replace |
| `affix_overrides` | `{ "<slot name>": { "<key>": "<affix>" } }`: change single affixes of an inherited slot |
| `stems` | named stems derived from the base stem by rule, e.g. `"oblique": [{"match": "a$", "replace": "e"}]` |
| `stem_selection` | `[{ "when": "case=gen,dat", "stem": "oblique" }]`: first match picks the stem |
| `merge` | `{ "number": { "du": "pl" } }`: dual cells use the plural cell's form. Limited to a context: `{ "du": { "to": "pl", "when": { "case": "gen" } } }`; several contexts: a list, first match wins. `null` cancels an inherited merge |
| `uninflected` | `["gender"]`: features the class doesn't inflect for; every value takes the first value's form, and its lexemes have the feature as intrinsic |
| `intrinsic` | `{ "gender": "f" }`: default intrinsic values for the class's lexemes |

**Words**: `stem`, `pos`, `pattern`, plus these optional fields:
- `gloss`: tells homographs apart.
- `overrides`: spec → form, list of variants, or `null` for no form. The most
  specific spec wins; on a tie, the later one.
- `merge`: special merges for this lexeme; each replaces its class's merge for
  the same value, and `null` gives that value its own form.
- `stems`: supplies irregular named stems.
- `intrinsic`: values of its intrinsic features (those of its part of speech,
  plus any its class doesn't inflect for); the class's defaults fill the rest.
- `note`: a free-form note, shown when the lexeme is hovered.

Other fields on lexemes and at the top level are kept when saving.

**Parts of speech** list the features their lexemes are inflected for (the
paradigm, in order) and the **intrinsic** ones each lexeme has one value of (a
noun's gender, a pronoun's person). Any other feature doesn't apply.

**Merges** belong to inflection classes (inherited along `extends`), with
special overrides on single lexemes. A merge can be limited to a context: "dual
= plural, but only in the genitive". A merged cell is the same form as its
target. It is never reported as a collision, and it is counted separately from
accidental syncretism in the statistics. Overrides are matched against the
target cell, so an override that names only merged-away cells is an error.
Older files with language-wide merges load with each one moved into the base
classes of the parts of speech that have that feature, so forms stay the same.

## Validation

Problems are caught when the file loads, not when a form is first needed:
- unknown features or values;
- a paradigm feature listed before the feature its `applies_when` depends on;
- a slot with no affix for some cell, or an affix key that no cell uses (typos);
- merge cycles, or merges that leave a cell incomplete;
- overrides or named stems the pattern can't use;
- `extends` cycles.

## Library use

```ts
import { Lexicon, statistics, formatStatistics, CollisionError } from "lingbat";
import { withDictionary } from "lingbat/node";

await withDictionary("dict.json", (lex) => {
  lex.preview({ stem: "pel", pos: "noun", pattern: "noun_a" });     // forms, nothing added
  lex.checkWord({ stem: "pel", pos: "noun", pattern: "noun_a" });   // collisions, nothing added
  const { id } = lex.addWord({ stem: "pel", pos: "noun", pattern: "noun_a" }); // throws CollisionError
  lex.paradigm(id);                // every cell: key, values, canonical, merged, forms, status
  lex.lookup("pelen");             // which words/cells produce a form
  lex.updatePattern("noun_a", def); // regenerates its words; throws CollisionError (or allowCollisions)
  lex.renamePattern("noun_a", "decl_1"); lex.removePattern("old"); lex.checkPattern(name, def);
  console.log(formatStatistics(statistics(lex, { source: "forms", pos: "noun" })));
});                                // saved here (also if the callback throws)
```

In a browser, use `new Lexicon(json)` / `Lexicon.fromJSON(text)` and
`lex.serialize()` + `lex.markSaved()` with whatever storage the page uses.
`lex.dirty` tells you whether there is anything to save.

**Large languages.** `new Lexicon(json, { deferForms: true })` checks the lexemes
but leaves their forms for later: `lex.paradigm(id)` works out one lexeme's,
`lex.workOnForms(n)` the next n (returning how many are left, also
`lex.pendingForms`), and anything that needs them all (collisions, spelling,
statistics, changes) finishes them first. Use it for data this program saved: an
override for a merged cell is then only found when the forms are worked out.
`lex.collisionsOf(id)` gives one lexeme's collisions without listing them all,
`lex.collisionCount` and `lex.collidingWordIds()` how many forms are shared and by
which lexemes (kept up to date, so instant), `lex.lookupPrefix(text, limit)` forms
starting with some text, and `lex.wordCount` the number of lexemes. Spelling
results are remembered per form by each `Orthography`;
`lex.spellingProblems(orthography)` checks every form against other (draft) rules.

**Checks a little at a time.** `lex.checkPatternStepwise(name, def)` and
`lex.checkGrammarStepwise(file)` check a change without blocking: call `step()`
until it returns true, showing `progress` and the `collisions` found so far, then
`apply({ allowCollisions })` makes the change without checking again. A mistake is
left in `error`, as is a change to the language while the check was running.
`lex.spellingProblemsStepwise(orthography)` does the same for spelling, with the
problems so far in `found`, and `statisticsStepwise(lex, options)` for statistics.

**Copies.** What `lex.words`, `lex.toJSON()` and the like return can be changed
freely. A word's `def` is copied when first read, so listing every lexeme is
quick; `lex.settings()` is `toJSON()` without the lexemes, for when only the
grammar, classes or orthography are needed.

**Versions as differences.** `diff(a, b)` and `applyDelta(a, delta)` (any JSON);
`pushVersion(chain, { id, time, text })` adds a version to a history chain,
`readChain(chain)` and `versionText(chain, id)` read it back, and `toChain`
converts whole versions.

## Statistics

`stats` covers:
- **Letters:** frequency overall, at the start and end of words, and by position.
- **Letter pairs and endings:** bigrams (including pairs that never occur) and the commonest endings.
- **Lengths:** word-length distribution.
- **Structure:** words per part of speech and pattern; irregularity (overrides, own merges, own stems); forms that belong to more than one word.
- **Merges:** which merges are in effect, and whether each was set by a class or a lexeme.
- **Accidental syncretism:** cells that differ in exactly one feature but have the same form. Each is reported as *always* the same or the same *in some contexts*. For example, nominative = vocative only in vowel-final nouns.

Everything is counted over the dictionary as a word list, not over real-text
frequency. `--json` gives the raw data.

## Compatibility with the Python version

Files without `format_version` are read as format 1. Their regexes are
converted to JavaScript syntax: `\Z`→`$`, `\1`→`$1`, `(?P<n>`→`(?<n>`. The
original file is untouched until something changes or you run `migrate`, after
which it is format 2 and **the Python script can no longer read it** (its
regexes would be in JavaScript syntax). The `form=` prefix appears in cell
names for forms-style patterns (`form=past`). Bare names still work in
overrides.

New regexes are JavaScript with the `u` flag, so unnecessary escapes like `\-`
outside a character class are errors.
