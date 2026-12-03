// A short, human-readable list of what changed between two versions of a dictionary
// file, for the version history. Browser-safe: no Node imports.

import type { DictionaryFile, WordDef } from "./types.ts";

const json = (x: unknown) => JSON.stringify(x ?? null);
/** Versions read from a chain share what they have in common, so most comparisons end at once. */
const same = (a: unknown, b: unknown) => a === b || json(a) === json(b);
const wordKey = (w: WordDef) => `${w.stem}\u0000${w.pos}\u0000${w.gloss ?? ""}`;
const wordName = (w: WordDef) => (w.gloss ? `${w.stem} “${w.gloss}”` : w.stem);

function list(names: string[], max = 4): string {
  return names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

/** What changed from `before` to `after`, as short sentences. */
export function describeChanges(before: DictionaryFile, after: DictionaryFile): string[] {
  const out: string[] = [];

  // Words, matched by stem, part of speech and gloss.
  const bw = new Map((before.words ?? []).map((w) => [wordKey(w), w]));
  const aw = new Map((after.words ?? []).map((w) => [wordKey(w), w]));
  const added = [...aw].filter(([k]) => !bw.has(k)).map(([, w]) => w);
  const removed = [...bw].filter(([k]) => !aw.has(k)).map(([, w]) => w);
  const changed = [...aw].filter(([k, w]) => bw.has(k) && !same(bw.get(k), w)).map(([, w]) => w);
  // An edited stem or gloss looks like remove + add; pair them up by position in the list.
  const edited: string[] = [];
  for (const w of [...added]) {
    const i = (after.words ?? []).indexOf(w);
    const old = (before.words ?? [])[i];
    if (old && removed.includes(old)) {
      edited.push(`${wordName(old)} → ${wordName(w)}`);
      added.splice(added.indexOf(w), 1);
      removed.splice(removed.indexOf(old), 1);
    }
  }
  if (added.length) out.push(`added ${added.length === 1 ? "lexeme" : "lexemes"} ${list(added.map(wordName))}`);
  if (removed.length) out.push(`removed ${removed.length === 1 ? "lexeme" : "lexemes"} ${list(removed.map(wordName))}`);
  if (edited.length) out.push(`edited ${list(edited)}`);
  if (changed.length) out.push(`changed ${changed.length === 1 ? "lexeme" : "lexemes"} ${list(changed.map(wordName))}`);

  // Classes, with renames spotted by identical definitions.
  const bp = before.patterns ?? {};
  const ap = after.patterns ?? {};
  const newClasses = Object.keys(ap).filter((n) => !(n in bp));
  const goneClasses = Object.keys(bp).filter((n) => !(n in ap));
  const renamed: string[] = [];
  for (const n of [...newClasses]) {
    const from = goneClasses.find((g) => json({ ...bp[g], extends: undefined }) === json({ ...ap[n], extends: undefined }));
    if (from) {
      renamed.push(`${from} → ${n}`);
      newClasses.splice(newClasses.indexOf(n), 1);
      goneClasses.splice(goneClasses.indexOf(from), 1);
    }
  }
  const changedClasses = Object.keys(ap).filter((n) => n in bp && !same(bp[n], ap[n]));
  if (newClasses.length) out.push(`new ${newClasses.length === 1 ? "class" : "classes"} ${list(newClasses)}`);
  if (goneClasses.length) out.push(`deleted ${goneClasses.length === 1 ? "class" : "classes"} ${list(goneClasses)}`);
  if (renamed.length) out.push(`renamed ${renamed.length === 1 ? "class" : "classes"} ${list(renamed)}`);
  if (changedClasses.length) out.push(`changed ${changedClasses.length === 1 ? "class" : "classes"} ${list(changedClasses)}`);

  // Grammar and alphabet.
  const bpos = before.paradigms ?? {};
  const apos = after.paradigms ?? {};
  const newPos = Object.keys(apos).filter((p) => !(p in bpos));
  const gonePos = Object.keys(bpos).filter((p) => !(p in apos));
  const changedPos = Object.keys(apos).filter((p) => p in bpos && json(bpos[p]) !== json(apos[p]));
  if (newPos.length) out.push(`new part of speech ${list(newPos)}`);
  if (gonePos.length) out.push(`deleted part of speech ${list(gonePos)}`);
  if (changedPos.length) out.push(`changed the features of ${list(changedPos)}`);
  const bf = before.features ?? {};
  const af = after.features ?? {};
  const changedFeatures = [...new Set([...Object.keys(bf), ...Object.keys(af)])].filter((f) => json(bf[f]) !== json(af[f]));
  if (changedFeatures.length) out.push(`changed ${changedFeatures.length === 1 ? "feature" : "features"} ${list(changedFeatures)}`);
  if (json(before.orthography) !== json(after.orthography)) out.push("changed the alphabet");
  if (json(before.name) !== json(after.name)) out.push(typeof after.name === "string" ? `renamed the language to “${after.name}”` : "removed the language's name");
  if (json(before.description) !== json(after.description)) out.push("changed the description");
  const known = new Set(["format_version", "name", "description", "orthography", "features", "paradigms", "merge", "patterns", "words"]);
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!known.has(k) && json(before[k]) !== json(after[k])) out.push(`changed “${k}”`);
  }
  if (json(before.merge) !== json(after.merge)) out.push("changed language-wide merges");

  if (!out.length && json(before) !== json(after)) out.push("other changes");
  return out;
}
