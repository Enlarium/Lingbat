// A language as a ZIP of JSON files, one per part, with fixed names:
//
//   <name>/language.json     name, description, format; any other notes
//   <name>/alphabet.json     letters (grapheme -> pronunciation and kind), stress, hiatus mark
//   <name>/spelling.json     letter classes and spelling rules
//   <name>/grammar.json      features, parts of speech (their feature order), language-wide merges
//   <name>/paradigms.json    inflection classes
//   <name>/lexemes.json      the lexemes (words)
//   <name>/history/index.json            saved versions, newest first: [{ id, time, restoredFrom? }]
//   <name>/history/<id>.json             one version whole: { language, alphabet, spelling, grammar, paradigms, lexemes }
//   <name>/history/<id>.delta.json       or only what differs from the next newer version in the
//                                        index (see delta.ts); the newest version, and every 50th,
//                                        are kept whole
//
// Inside the program a language is one DictionaryFile (what Lexicon reads and
// writes); splitDictionary and joinDictionary convert between the two. ZIPs saved
// by earlier versions (a whole dictionary in language.json) still open.
// Browser-safe: no Node imports.

import { DictionaryError, FORMAT_VERSION, type DictionaryFile } from "./types.ts";
import { unzip, zip } from "./zip.ts";
import { applyDelta, diff, type Delta } from "./delta.ts";
import { chainFromFiles, readChain, type ChainVersion } from "./versions.ts";

export const PACKAGE_FORMAT = "lingbat";
/** The format tag of ZIPs saved before the program was named Lingbat. */
const OLD_FORMATS = ["inflection-lexicon"];
export const PACKAGE_VERSION = 4;

/** The parts of a language, by file name (without ".json"). */
export const PARTS = ["language", "alphabet", "spelling", "grammar", "paradigms", "lexemes"] as const;
export type PartName = (typeof PARTS)[number];
export type LanguageParts = Record<PartName, Record<string, unknown>>;

/** A saved version: whole (dictionary JSON text) or as a delta from the next newer one (see versions.ts). */
export type PackagedVersion = ChainVersion;

export interface LanguagePackage {
  name: string;
  /** The whole language as one dictionary (JSON text), for Lexicon.fromJSON. */
  text: string;
  /** Newest first, as a chain of whole versions and deltas; empty when the package has no history. */
  versions: PackagedVersion[];
  /** Files in the ZIP that aren't part of a language (reported, not kept). */
  ignored?: string[];
}

/** A file-system-friendly version of a language name (keeps letters of any script). */
export function slug(name: string): string {
  const s = name.normalize("NFC").trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "").replace(/\s+/g, "-").replace(/^\.+/, "");
  return s || "language";
}

const isObject = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** One dictionary -> its parts. Nothing is lost: unknown top-level fields go to language.json. */
export function splitDictionary(file: DictionaryFile): LanguageParts {
  const { format_version: _v, orthography, features, paradigms, intrinsic, merge, patterns, words, ...rest } = file;
  const { graphemes, letter_classes, spelling_rules, ...alphabetSettings } = orthography ?? {};
  return {
    language: { format: PACKAGE_FORMAT, version: PACKAGE_VERSION, ...rest },
    alphabet: { letters: graphemes ?? {}, ...alphabetSettings },
    spelling: { letter_classes: letter_classes ?? {}, rules: spelling_rules ?? [] },
    grammar: {
      features: features ?? {},
      parts_of_speech: Object.fromEntries(Object.entries(paradigms ?? {}).map(([pos, order]) => [pos, { inflected: order, intrinsic: intrinsic?.[pos] ?? [] }])),
      ...(merge && Object.keys(merge).length ? { merge } : {}),
    },
    paradigms: { inflection_classes: patterns ?? {} },
    lexemes: { lexemes: words ?? [] },
  };
}

/** Parts -> one dictionary. Missing parts are empty; parts of the wrong shape are errors naming the file. */
export function joinDictionary(parts: Partial<Record<PartName, unknown>>): DictionaryFile {
  const part = (name: PartName): Record<string, unknown> => {
    const p = parts[name];
    if (p === undefined) return {};
    if (!isObject(p)) throw new DictionaryError(`${name}.json must contain an object`);
    return p;
  };
  const field = <T>(name: PartName, key: string, fallback: T, check: (x: unknown) => boolean, what: string): T => {
    const v = part(name)[key];
    if (v === undefined) return fallback;
    if (!check(v)) throw new DictionaryError(`${name}.json: "${key}" must be ${what}`);
    return v as T;
  };
  const { format, version, ...language } = part("language");
  if (format !== undefined && format !== PACKAGE_FORMAT && !OLD_FORMATS.includes(format as string)) throw new DictionaryError(`language.json: not a language file ("format": ${JSON.stringify(format)})`);
  if (typeof version === "number" && version > PACKAGE_VERSION) {
    throw new DictionaryError(`language.json: made by a newer version of the program (format ${version}; this one reads up to ${PACKAGE_VERSION})`);
  }
  const { letters: _l, ...alphabetSettings } = part("alphabet");
  const { features: _f, parts_of_speech: _p, merge, ...grammarRest } = part("grammar");
  void grammarRest;
  const orthography = {
    ...alphabetSettings,
    graphemes: field("alphabet", "letters", {}, isObject, "an object of letters"),
    letter_classes: field("spelling", "letter_classes", {}, isObject, "an object of letter classes"),
    spelling_rules: field("spelling", "rules", [], Array.isArray, "a list of rules"),
  };
  return {
    format_version: FORMAT_VERSION,
    ...language,
    orthography,
    features: field("grammar", "features", {}, isObject, "an object of features"),
    ...partsOfSpeech(field("grammar", "parts_of_speech", {}, isObject, "an object of parts of speech")),
    ...(merge !== undefined ? { merge: merge as DictionaryFile["merge"] } : {}),
    patterns: field("paradigms", "inflection_classes", {}, isObject, "an object of inflection classes"),
    words: field("lexemes", "lexemes", [], Array.isArray, "a list of lexemes"),
  };
}

/** grammar.json's parts of speech -> the dictionary's inflected (paradigms) and intrinsic lists. An older plain list means "inflected". */
function partsOfSpeech(pos: Record<string, unknown>): Pick<DictionaryFile, "paradigms" | "intrinsic"> {
  const paradigms: Record<string, string[]> = {};
  const intrinsic: Record<string, string[]> = {};
  for (const [name, p] of Object.entries(pos)) {
    if (Array.isArray(p)) { paradigms[name] = p as string[]; continue; }
    if (!isObject(p)) throw new DictionaryError(`grammar.json: part of speech "${name}" must list its features`);
    const list = (k: string) => {
      const v = p[k] ?? [];
      if (!Array.isArray(v)) throw new DictionaryError(`grammar.json: "${name}".${k} must be a list of features`);
      return v as string[];
    };
    paradigms[name] = list("inflected");
    if (list("intrinsic").length) intrinsic[name] = list("intrinsic");
  }
  return { paradigms, ...(Object.keys(intrinsic).length ? { intrinsic } : {}) };
}

const json = (x: unknown) => JSON.stringify(x, null, 2) + "\n";

/** The language as a ZIP: one folder named after it, one JSON file per part, and the history. */
export async function packLanguage(p: LanguagePackage): Promise<Uint8Array> {
  const dir = slug(p.name);
  const parts = splitDictionary(JSON.parse(p.text) as DictionaryFile);
  const files: Array<{ name: string; data: string }> = PARTS.map((n) => ({ name: `${dir}/${n}.json`, data: json(parts[n]) }));
  if (p.versions.length) {
    // Each version as its parts; whole where the chain has it whole, else what differs from the version before it in the ZIP.
    const listed: Array<{ id: string; time: string; restoredFrom?: string }> = [];
    let newer: LanguageParts | null = null;
    for (const v of readChain(p.versions)) {
      let parts: LanguageParts;
      try {
        if (v.file === null) throw new Error("unreadable");
        parts = splitDictionary(v.file as DictionaryFile);
      } catch {
        newer = null;
        continue; // an unreadable old version is left out rather than breaking the save
      }
      const whole = newer === null || p.versions.find((x) => x.id === v.id)!.text !== undefined;
      const d = whole ? undefined : diff(newer, parts);
      files.push(d === undefined
        ? { name: `${dir}/history/${v.id}.json`, data: json(parts) }
        : { name: `${dir}/history/${v.id}.delta.json`, data: json(d ?? { keys: {} }) });
      listed.push({ id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}) });
      newer = parts;
    }
    files.splice(PARTS.length, 0, { name: `${dir}/history/index.json`, data: json(listed) });
  }
  return zip(files);
}

const parse = (text: string, file: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new DictionaryError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
};

const nameOf = (file: DictionaryFile, fallback: string) => (typeof file.name === "string" && file.name.trim() ? file.name.trim() : fallback);

/**
 * Read a language ZIP. The dictionary comes back as one JSON text (check it with
 * Lexicon.fromJSON). ZIPs from earlier versions, with the whole dictionary in
 * language.json, are read too.
 */
export async function unpackLanguage(data: Uint8Array, fileName = "language.zip"): Promise<LanguagePackage> {
  const isZip = data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b;
  if (!isZip) throw new DictionaryError(`${fileName} is not a ZIP file. Languages are saved and opened as .zip files.`);
  const entries = await unzip(data);
  const decoder = new TextDecoder();
  const text = (name: string) => {
    const e = entries.find((x) => x.name === name);
    return e && decoder.decode(e.data);
  };
  const main = entries.find((e) => /(^|\/)language\.json$/.test(e.name) && !e.name.includes("history/"));
  if (!main) throw new DictionaryError(`${fileName} has no language.json: it isn't a language saved by this program`);
  const dir = main.name.slice(0, main.name.length - "language.json".length);
  const folder = dir.replace(/\/$/, "").split("/").pop() || fileName.replace(/\.zip$/i, "");
  const language = parse(text(main.name)!, "language.json");

  // Earlier versions: the whole dictionary in language.json, history versions likewise.
  const legacy = isObject(language) && ("words" in language || "patterns" in language);
  let file: DictionaryFile;
  if (legacy) {
    file = language as DictionaryFile;
  } else {
    const parts: Partial<Record<PartName, unknown>> = {};
    for (const n of PARTS) {
      const t = text(`${dir}${n}.json`);
      if (t !== undefined) parts[n] = parse(t, `${n}.json`);
    }
    file = joinDictionary(parts);
  }

  const read: Array<{ id: string; time: string; restoredFrom?: string; file: unknown }> = [];
  const index = text(`${dir}history/index.json`);
  if (index !== undefined) {
    const list = parse(index, "history/index.json");
    if (Array.isArray(list)) {
      let newer: unknown = null; // the previous version's content as stored (parts, or a whole dictionary in old ZIPs)
      for (const v of list as Array<{ id: string; time: string; restoredFrom?: string }>) {
        const m = { id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}) };
        const whole = text(`${dir}history/${v.id}.json`);
        const delta = whole === undefined ? text(`${dir}history/${v.id}.delta.json`) : undefined;
        let content: unknown = null;
        try {
          if (whole !== undefined) content = parse(whole, `history/${v.id}.json`);
          else if (delta !== undefined && newer !== null) content = applyDelta(newer, parse(delta, `history/${v.id}.delta.json`) as Delta);
        } catch { content = null; }
        newer = content;
        if (content === null) continue; // missing or unreadable: left out
        const dict = legacy || (isObject(content) && "words" in content) ? content as DictionaryFile : joinDictionary(content as Partial<Record<PartName, unknown>>);
        read.push({ ...m, file: dict });
      }
    }
  }
  const versions = chainFromFiles(read);
  const known = new Set([...PARTS.map((n) => `${dir}${n}.json`), main.name]);
  const ignored = entries.map((e) => e.name).filter((n) => !known.has(n) && !n.startsWith(`${dir}history/`));
  return { name: nameOf(file, folder), text: JSON.stringify(file, null, 2) + "\n", versions, ...(ignored.length ? { ignored } : {}) };
}
