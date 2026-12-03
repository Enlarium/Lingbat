// Reading the alphabet (grapheme -> phoneme tables) from a Markdown description
// of a language. Browser-safe: no Node imports.

import { DictionaryError, type GraphemeDef } from "./types.ts";

/** Split a Markdown table row "| a | b |" into trimmed cells. */
function cells(line: string): string[] {
  const t = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return t.split("|").map((c) => c.trim());
}

const isSeparator = (line: string) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line);

/**
 * Every table with "Graph" and "Phone" columns becomes a grapheme. A table under a
 * heading containing "consonant" gives consonants, one under a heading containing
 * "vowel" gives vowels (up to level 3); a "Class" column, if present, overrides the
 * heading. Phones may be written /x/ or [x]. Other columns are kept as properties of
 * the grapheme (e.g. "transcribe"). HTML comments are skipped, so commented-out
 * drafts don't count. Spelling rules are not read from the text: they live in the
 * dictionary file (orthography.letter_classes and spelling_rules).
 */
export function parseAlphabet(markdown: string): Record<string, GraphemeDef> {
  const text = markdown.replace(/<!--[\s\S]*?(-->|$)/g, "");
  const lines = text.split(/\r?\n/);
  const out: Record<string, GraphemeDef> = {};
  const where = new Map<string, number>();
  let headingClass: GraphemeDef["class"] | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const heading = /^(#{1,6})\s*(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      const title = heading[2]!.toLowerCase();
      if (level <= 3) headingClass = /consonant/.test(title) ? "consonant" : /vowel/.test(title) ? "vowel" : null;
      continue;
    }
    if (!line.trim().startsWith("|") || !isSeparator(lines[i + 1] ?? "")) continue;
    const head = cells(line).map((c) => c.toLowerCase());
    const g = head.indexOf("graph");
    const p = head.indexOf("phone");
    const c = head.indexOf("class");
    i++; // separator
    while (i + 1 < lines.length && lines[i + 1]!.trim().startsWith("|")) {
      i++;
      if (g < 0 || p < 0) continue;
      const row = cells(lines[i]!);
      const cls = c >= 0 ? (row[c] ?? "").toLowerCase() : headingClass;
      if (cls !== "consonant" && cls !== "vowel") continue;
      const graph = (row[g] ?? "").normalize("NFC");
      const ipa = (row[p] ?? "").replace(/^[/[]\s*|\s*[/\]]$/g, "").normalize("NFC");
      if (!graph || !ipa) continue;
      const sound = ipa === "∅" || ipa === "-" ? "" : ipa; // a silent letter
      const prev = out[graph];
      if (prev && (prev.ipa !== sound || prev.class !== cls)) {
        throw new DictionaryError(`grapheme "${graph}" is defined twice: /${prev.ipa}/ (line ${where.get(graph)}) and /${ipa}/ (line ${i + 1})`);
      }
      const def: GraphemeDef = { ipa: sound, class: cls };
      head.forEach((name, col) => {
        if (col === g || col === p || col === c || !name) return;
        const v = (row[col] ?? "").trim();
        if (v) def[name.replace(/\s+/g, "_")] = v;
      });
      out[graph] = def;
      where.set(graph, i + 1);
    }
  }
  if (!Object.keys(out).length) throw new DictionaryError("no Graph/Phone tables found under a Consonants or Vowels heading (or with a Class column)");
  return out;
}
