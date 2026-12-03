#!/usr/bin/env node
// Command-line interface. Run with: node src/node/cli.ts DICTIONARY COMMAND [...]

import { parseArgs } from "node:util";
import { parseSpec, specMatches } from "../features.ts";
import { readFileSync } from "node:fs";
import { parseAlphabet } from "../alphabet.ts";
import { Lexicon } from "../lexicon.ts";
import { parseMerges, parseOverrides, parseStems } from "../input.ts";
import { STAT_SOURCES, formatStatistics, statistics, type StatSource } from "../stats.ts";
import { CollisionError, DictionaryError, describeCollision, summarizeCollisions, type Collision, type StressRule, type WordDef } from "../types.ts";
import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { packLanguage, type PackagedVersion } from "../package.ts";
import { listVersions, readVersion } from "./history.ts";
import { toChain } from "../versions.ts";
import { loadDictionary, loadPackage, saveDictionary, savePackage } from "./store.ts";

const HELP = `Usage: lingbat LANGUAGE COMMAND [options]

LANGUAGE is a language .zip (as saved by the web page) or a dictionary .json file.

Commands
  check [--all]                 forms shared by different words, grouped by word
                                (--all lists every form); exit 1 if any
  add STEM POS PATTERN          add a word, then save
      -o, --override "SPEC=>VALUE"  SPEC like "case=nom|number=sg" (or a form name);
                                    VALUE "a,b" = variants, empty = no such form
      --merge FEATURE:FROM=TO   word-level merge (empty TO cancels an inherited one)
      --stem NAME=VALUE         supply a named stem, e.g. oblique=tel
      --gloss TEXT              meaning, to tell homographs apart
      --force                   add even if it collides
      --all                     list every colliding form
  forms STEM [--pos P] [--filter SPEC] [--hide-merged] [--ipa]
  lookup FORM                   which words and cells produce FORM
  remove STEM POS [--gloss G]
  stats [--source stems|forms] [--pos P] [--top N] [--json]
  info                          features, paradigms and patterns
  ipa TEXT…                     IPA transcription of written forms
  spelling [--all]              forms with letters outside the alphabet or that break
                                its spelling rules (orthography.spelling_rules),
                                grouped by rule (--all lists every form); exit 1 if any
  alphabet FILE.md [--stress R] read the alphabet (Graph/Phone tables under Consonants
                                and Vowels headings) into the dictionary, keeping its
                                spelling rules; stress rule R: none, initial, final,
                                penult or latin
  migrate                       rewrite the file in format 2 (JavaScript regex syntax)
  export OUT.zip [--force]      save the language as a .zip for the web page, with its
                                history (--force overwrites OUT.zip)

The dictionary is created if missing and saved only when something changed.`;

function fail(msg: string, code = 2): never {
  console.error(`error: ${msg}`);
  process.exit(code);
}

function printCollisions(collisions: Collision[], all: boolean): void {
  const lines = all ? collisions.map(describeCollision) : summarizeCollisions(collisions);
  for (const l of lines) console.log("  " + l);
  if (!all && collisions.length > lines.length) console.log("  (use --all to list every form)");
}

function showForms(lex: Lexicon, stem: string, pos: string | undefined, filter: string | undefined, hideMerged: boolean, ipa: boolean): void {
  const words = lex.find(stem, pos);
  if (!words.length) return console.log(`no lexeme with stem "${stem}"`);
  const spec = parseSpec(filter, "--filter");
  for (const w of words) {
    const cells = lex.paradigm(w.id).filter((c) => specMatches(spec, c.values) && !(hideMerged && c.merged));
    console.log(`${w.label}  [${w.pattern}]  ${cells.length} cells`);
    const width = Math.min(60, Math.max(...cells.map((c) => c.key.length), 0));
    for (const c of cells) {
      const forms = c.forms.length ? c.forms.map((f) => (ipa ? `${f} ${lex.orthography.transcribe(f).ipa}` : f)).join(" / ") : "—";
      const note = c.merged ? `  (= ${c.canonical})` : c.status === "override" ? "  *" : c.status === "missing" ? "  (none)" : "";
      console.log(`  ${c.key.padEnd(width)}  ${forms}${note}`);
    }
  }
  console.log("\n  * override   (= …) merged: uses that cell's form");
}

function showInfo(lex: Lexicon): void {
  const data = lex.toJSON();
  console.log(`Format ${lex.loadedVersion}${lex.loadedVersion === 1 ? " (Python version; saved as 2 on next change)" : ""}, ${lex.words.length} lexemes`);
  if (data.features && Object.keys(data.features).length) {
    console.log("\nFeatures");
    for (const [name, f] of Object.entries(data.features)) {
      const when = f.applies_when ? `   when ${typeof f.applies_when === "string" ? f.applies_when : JSON.stringify(f.applies_when)}` : "";
      console.log(`  ${name}: ${f.values.join(" ")}${when}`);
    }
  }
  if (data.paradigms && Object.keys(data.paradigms).length) {
    console.log("\nParadigms");
    for (const [pos, order] of Object.entries(data.paradigms)) console.log(`  ${pos}: ${order.join(" > ")}`);
  }
  console.log("\nPatterns");
  for (const name of lex.patternNames) {
    const p = lex.getPattern(name)!;
    const words = lex.words.filter((w) => w.pattern === name).length;
    const def = data.patterns[name]!;
    console.log(`  ${name}  (${p.pos ?? "any pos"}, ${p.kind}${def.extends ? `, extends ${def.extends}` : ""}): ${p.cells.length} cells, ${words} lexeme${words === 1 ? "" : "s"}`);
  }
}

async function main(argv: string[]): Promise<number> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      override: { type: "string", short: "o", multiple: true, default: [] },
      merge: { type: "string", multiple: true, default: [] },
      stem: { type: "string", multiple: true, default: [] },
      gloss: { type: "string" },
      force: { type: "boolean", default: false },
      pos: { type: "string" },
      filter: { type: "string" },
      "hide-merged": { type: "boolean", default: false },
      ipa: { type: "boolean", default: false },
      stress: { type: "string" },
      source: { type: "string", default: "stems" },
      top: { type: "string", default: "15" },
      json: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [path, command, ...args] = positionals;
  if (o.help || !path || !command) {
    console.log(HELP);
    return o.help ? 0 : 2;
  }

  // A .zip keeps its history inside; a .json file keeps it in a hidden folder next to it.
  const isZip = path.toLowerCase().endsWith(".zip");
  let lex: Lexicon;
  let pkg: { name: string; versions: PackagedVersion[] } = { name: basename(path).replace(/\.(zip|json)$/i, ""), versions: [] };
  try {
    if (isZip) {
      const loaded = await loadPackage(path);
      lex = loaded.lex;
      pkg = { name: loaded.name, versions: loaded.versions };
    } else {
      lex = loadDictionary(path);
    }
  } catch (e) {
    fail((e as Error).message);
  }
  const persist = async (force = false) => (isZip ? savePackage(lex, path, pkg, { force }) : saveDictionary(lex, path, { force }));
  let status = 0;
  try {
    switch (command) {
      case "check": {
        const collisions = lex.findCollisions();
        if (!collisions.length) console.log(`No collisions among ${lex.words.length} lexemes.`);
        else {
          console.log(`${collisions.length} colliding form(s) among ${lex.words.length} lexemes:`);
          printCollisions(collisions, o.all);
          status = 1;
        }
        break;
      }
      case "add": {
        const [stem, pos, pattern] = args;
        if (!stem || !pos || !pattern) fail("add needs STEM POS PATTERN");
        const def: WordDef = { stem, pos, pattern };
        if (o.gloss) def.gloss = o.gloss;
        const overrides = parseOverrides(o.override);
        if (Object.keys(overrides).length) def.overrides = overrides;
        const merge = parseMerges(o.merge);
        if (merge) def.merge = merge;
        const stems = parseStems(o.stem);
        if (stems) def.stems = stems;
        const { collisions } = lex.addWord(def, { allowCollisions: o.force });
        console.log(`Added ${stem} (${pos}).${collisions.length ? " Collisions:" : ""}`);
        printCollisions(collisions, o.all);
        break;
      }
      case "forms":
        if (!args[0]) fail("forms needs STEM");
        if (o.ipa && !lex.orthography.hasAlphabet) fail("no alphabet in this dictionary (see the alphabet command)");
        showForms(lex, args[0], o.pos, o.filter, o["hide-merged"], o.ipa);
        break;
      case "lookup": {
        if (!args[0]) fail("lookup needs FORM");
        const occs = lex.lookup(args[0]);
        if (!occs.length) console.log(`'${args[0]}' is not a form of any lexeme`);
        for (const x of occs) {
          console.log(`  ${x.word} [${x.cell}]${x.alsoFills.length ? ` (+${x.alsoFills.length} merged cells)` : ""}`);
        }
        break;
      }
      case "remove": {
        if (!args[0] || !args[1]) fail("remove needs STEM POS");
        console.log(`Removed ${lex.removeWhere(args[0], args[1], o.gloss)} lexeme(s).`);
        break;
      }
      case "stats": {
        if (!STAT_SOURCES.includes(o.source as StatSource)) fail(`--source must be ${STAT_SOURCES.join(" or ")}`);
        const top = Number(o.top);
        if (!Number.isInteger(top) || top < 0) fail("--top must be a whole number");
        const s = statistics(lex, { source: o.source as StatSource, pos: o.pos, top: top || undefined });
        console.log(o.json ? JSON.stringify(s, null, 2) : formatStatistics(s));
        break;
      }
      case "info":
        showInfo(lex);
        break;
      case "ipa": {
        if (!args.length) fail("ipa needs TEXT");
        if (!lex.orthography.hasAlphabet) fail("no alphabet in this dictionary (see the alphabet command)");
        for (const t of args) {
          const tr = lex.orthography.transcribe(t);
          console.log(`${t}  ${tr.ipa}${tr.unknown.length ? `   not in the alphabet: ${tr.unknown.join(" ")}` : ""}`);
        }
        break;
      }
      case "spelling": {
        if (!lex.orthography.hasAlphabet) fail("no alphabet in this dictionary (see the alphabet command)");
        const found = lex.spellingProblems();
        if (!found.length) {
          console.log(`Every form of ${lex.words.length} lexemes is spelled correctly.`);
          break;
        }
        const byMessage = new Map<string, typeof found>();
        for (const f of found) for (const p of f.problems) byMessage.set(p.message, [...(byMessage.get(p.message) ?? []), f]);
        console.log(`${found.length} form(s) break the spelling rules:`);
        for (const [message, forms] of [...byMessage].sort((a, b) => b[1].length - a[1].length)) {
          const shown = o.all ? forms : forms.slice(0, 5);
          console.log(`  ${message}: ${forms.length} form(s)`);
          for (const f of shown) console.log(`    ${f.surface}  ${f.word} [${f.cell}]`);
          if (shown.length < forms.length) console.log(`    … (use --all to list every form)`);
        }
        status = 1;
        break;
      }
      case "alphabet": {
        if (!args[0]) fail("alphabet needs FILE.md");
        const graphemes = parseAlphabet(readFileSync(args[0], "utf8"));
        const data = lex.toJSON();
        const orthography = { ...data.orthography, graphemes };
        if (o.stress !== undefined) orthography.stress = o.stress as StressRule;
        const next = new Lexicon({ ...data, orthography }); // validates, including the stress rule
        next.dirty = JSON.stringify(data.orthography ?? {}) !== JSON.stringify(orthography);
        lex = next;
        const counts = Object.values(graphemes).reduce((n, g) => ({ ...n, [g.class]: (n[g.class] ?? 0) + 1 }), {} as Record<string, number>);
        console.log(`${next.dirty ? "Read" : "Unchanged:"} ${Object.keys(graphemes).length} graphemes (${counts.consonant ?? 0} consonants, ${counts.vowel ?? 0} vowels); stress: ${next.orthography.stress}.`);
        const rules = next.orthography.spelling.size;
        console.log(rules ? `  ${rules} spelling rule(s) kept; run "spelling" to check the forms.` : "  No spelling rules yet: add letter_classes and spelling_rules to orthography (see README).");
        break;
      }
      case "migrate":
        await persist(true);
        console.log(`Saved ${path} in format 2.`);
        return 0;
      case "export": {
        const out = args[0];
        if (!out || !out.toLowerCase().endsWith(".zip")) fail("export needs OUT.zip");
        if (existsSync(out) && !o.force) fail(`${out} exists (use --force to overwrite it)`);
        // The history: the ZIP's own, or the versions kept next to a .json file.
        const versions = isZip ? pkg.versions : toChain(listVersions(path).map((v) => ({
          id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}), text: readVersion(path, v.id),
        })));
        const name = typeof lex.getProperty("name") === "string" ? (lex.getProperty("name") as string) : pkg.name;
        writeFileSync(out, await packLanguage({ name, text: lex.serialize(), versions }));
        console.log(`Saved “${name}” to ${out}, with ${versions.length} saved version(s). Import it in the web page under File › Import.`);
        return 0;
      }
      default:
        fail(`unknown command "${command}" (try --help)`);
    }
  } catch (e) {
    if (e instanceof CollisionError) {
      console.error("Not added: the new lexeme collides with existing lexemes:");
      const lines = o.all ? e.collisions.map(describeCollision) : summarizeCollisions(e.collisions);
      for (const l of lines) console.error("  " + l);
      console.error(`Use --force to add it anyway${o.all ? "" : ", or --all to list every form"}.`);
      status = 1;
    } else if (e instanceof DictionaryError) {
      console.error(`error: ${e.message}`);
      status = 2;
    } else {
      await persist();
      throw e;
    }
  }
  await persist();
  return status;
}

process.exitCode = await main(process.argv.slice(2));
