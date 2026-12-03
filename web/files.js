// Languages kept in this browser, and moving them in and out of it. Each File menu
// entry is a page (Open, New, Import) or an action (Save, Duplicate); the open
// language's name, description and alphabet have pages under Language. Nothing is
// stored on a server.

import { storage } from "./storage.js";

const STRESS = [
  ["none", "none (no stress marks)"],
  ["initial", "first syllable"],
  ["final", "last syllable"],
  ["penult", "second-to-last syllable"],
  ["latin", "by syllable weight (Latin rule: penult if heavy, else antepenult)"],
];

/**
 * @param ui helpers from app.js: { state, h, fill, plural, errorText, Lexicon, parseAlphabet, packLanguage,
 *   unpackLanguage, slug, openLanguage, save, renderAll, setStatus, tip, go, flush, afterDownload }
 */
export function createFileManager(ui) {
  const { state, h, fill, plural, errorText, Lexicon, parseAlphabet, packLanguage, unpackLanguage, slug,
    openLanguage, save, renderAll, afterDownload } = ui;
  const msg = (box, kind, text) => box && fill(box, h("div", { class: `msg ${kind}` }, text));

  /** After a change: keep it and re-render the page, then show the message in what is on screen now. */
  function changed(selector, text) {
    save();
    renderAll();
    msg(document.querySelector(`${selector} .section-msg`), "ok", text);
  }

  function downloadBytes(bytes, name, type) {
    const a = h("a", { href: URL.createObjectURL(new Blob([bytes], { type })), download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** A name not yet used by a language in this browser. */
  async function freeName(name) {
    const taken = new Set((await storage.list()).map((l) => l.name));
    if (!taken.has(name)) return name;
    for (let n = 2; ; n++) if (!taken.has(`${name} (${n})`)) return `${name} (${n})`;
  }

  /** Put the name into the dictionary itself, so it travels with the file. */
  function withName(text, name) {
    const { format_version, name: _old, ...rest } = JSON.parse(text);
    return JSON.stringify({ format_version, name, ...rest }, null, 2) + "\n";
  }

  /**
   * Check a language file without stopping the page: its lexemes at once, then every
   * form a little at a time, with progress in `box` (if given). Throws what a full load
   * would (a lexeme whose forms can't be made), so nothing broken is kept.
   */
  async function checkLanguage(text, box) {
    const checked = Lexicon.fromJSON(text, { deferForms: true });
    const total = checked.pendingForms;
    while (checked.pendingForms) {
      const t = performance.now();
      while (checked.pendingForms && performance.now() - t < 12) checked.workOnForms(25);
      if (box && checked.pendingForms) fill(box, h("p", { class: "muted" }, `Checking ${plural(total, "lexeme")}… ${Math.floor((100 * (total - checked.pendingForms)) / total)}%`));
      await new Promise((r) => setTimeout(r, 0));
    }
    if (box) fill(box);
    return checked;
  }

  // ---- actions ---------------------------------------------------------------------------

  /** Save: download the open language, with its version history, as <name>.zip. */
  async function saveZip() {
    if (!state.lex || !state.langId) return;
    await ui.flush();
    const versions = await storage.versions(state.langId);
    const bytes = await packLanguage({ name: state.name, text: state.lex.serialize(), versions });
    downloadBytes(bytes, `${slug(state.name)}.zip`, "application/zip");
    await storage.markDownloaded(state.langId, state.rev);
    afterDownload();
  }

  /** Duplicate: a copy of the open language (without its history), opened. */
  async function duplicate() {
    if (!state.lex) return;
    await ui.flush();
    const copy = await freeName(`${state.name} (copy)`);
    await openLanguage(await storage.create(copy, withName(state.lex.serialize(), copy)), `Duplicated as “${copy}”`);
  }

  // ---- File › Open ---------------------------------------------------------------------------

  async function renderOpen(box) {
    const langs = await storage.list();
    fill(box,
      h("h2", {}, "Open"),
      h("p", { class: "muted" }, "Cached languages. Use Save to make a persistent copy."),
      langs.length
        ? h("table", { class: "languages" },
            h("thead", {}, h("tr", {}, ["Language", "Lexemes", "Classes", "Changed", "Saved to your computer", ""].map((t) => h("th", {}, t)))),
            h("tbody", {}, langs.map((l) => h("tr", { class: l.id === state.langId ? "current" : "" },
              h("td", {}, h("strong", {}, l.name)),
              h("td", {}, l.words), h("td", {}, l.classes),
              h("td", { class: "muted" }, new Date(l.modified).toLocaleString()),
              h("td", {}, l.downloadedRev === null ? h("span", { class: "tag warn" }, "never")
                : l.downloadedRev === l.rev ? h("span", { class: "muted" }, new Date(l.downloadedAt).toLocaleString())
                : h("span", { class: "tag warn" }, "changed since")),
              h("td", { class: "actions" },
                l.id === state.langId ? h("span", { class: "tag" }, "open") : h("button", { onclick: () => openLanguage(l.id) }, "Open"),
                h("button", { class: "danger", onclick: () => removeLanguage(l, box) }, "Delete"))))))
        : h("p", {}, "No languages yet. Start a ", h("a", { class: "word-link", onclick: () => ui.go("new") }, "new language"), ", or ",
            h("a", { class: "word-link", onclick: () => ui.go("import") }, "import"), " a saved language."),
      h("h3", {}, "Examples"),
      h("p", { class: "muted" }, "Copy an example locally to explore and modify."),
      h("table", { class: "languages" },
        h("tbody", {}, EXAMPLES.map((ex) => h("tr", {},
          h("td", {}, h("strong", {}, ex.title)),
          h("td", { class: "muted" }, ex.about),
          h("td", { class: "actions" }, h("button", { onclick: () => openExample(ex, box) }, "Open")))))));
  }

  /** Example languages bundled with the site (examples/ next to the page). */
  const EXAMPLES = [
    { file: "spanish.json", title: "Spanish (sample)", about: "A small subset of Spanish as a natural-language example." },
  ];

  /** True while an example or import is being checked: one at a time. */
  let busy = false;

  async function openExample(ex, box) {
    if (busy) return;
    busy = true;
    const out = box.querySelector(":scope > .example-msg") ?? box.appendChild(h("div", { class: "section-msg example-msg" }));
    try {
      const res = await fetch(new URL(`examples/${ex.file}`, document.baseURI));
      if (!res.ok) throw new Error(`the example couldn't be downloaded (${res.status})`);
      const checked = await checkLanguage(await res.text(), out);
      const name = await freeName(checked.getProperty("name") ?? ex.title);
      const text = withName(checked.serialize(), name);
      // The checked language is shown as it is, so it takes the copy's name too.
      checked.setProperty("name", name);
      checked.markSaved();
      await openLanguage(await storage.create(name, text), `Opened a copy of the example as “${name}”`, checked);
    } catch (e) {
      msg(out, "error", `Can't open the example: ${errorText(e)}`);
    } finally { busy = false; }
  }

  async function removeLanguage(l, box) {
    const warn = l.downloadedRev === l.rev ? "" : " It has changes that were never saved to your computer.";
    if (!confirm(`Delete “${l.name}” and its history from this browser?${warn} This can't be undone.`)) return;
    await storage.remove(l.id);
    if (l.id === state.langId) await openLanguage(null);
    else renderOpen(box);
  }

  // ---- File › New -------------------------------------------------------------------------------

  function renderNew(box) {
    const name = h("input", { placeholder: "e.g. Old Tallish", class: "grow-input" });
    const out = h("div", { class: "section-msg" });
    const create = async () => {
      const n = name.value.trim();
      if (!n) return msg(out, "error", "Give the language a name.");
      const final = await freeName(n);
      const text = JSON.stringify({ format_version: 2, name: final, features: {}, paradigms: {}, patterns: {}, words: [] }, null, 2) + "\n";
      await openLanguage(await storage.create(final, text), "Created");
    };
    name.addEventListener("keydown", (e) => { if (e.key === "Enter") create(); });
    fill(box,
      h("h2", {}, "New language"),
      h("p", { class: "muted" }, "An empty language, kept in this browser. Then: parts of speech and their features, an alphabet (Language › Alphabet), inflection classes, and lexemes."),
      h("div", { class: "toolbar narrow" }, h("label", { class: "grow" }, "Name", name), h("button", { class: "primary", onclick: create }, "Create")),
      out);
    name.focus();
  }

  // ---- File › Import ------------------------------------------------------------------------------

  function renderImport(box) {
    const file = h("input", { type: "file", accept: ".zip,application/zip" });
    const out = h("div", { class: "section-msg" });
    file.addEventListener("change", async () => {
      const f = file.files?.[0];
      if (!f || busy) return;
      busy = true;
      try {
        const pkg = await unpackLanguage(new Uint8Array(await f.arrayBuffer()), f.name);
        const checked = await checkLanguage(pkg.text, out); // fails early with a clear message
        const named = typeof checked.getProperty("name") === "string";
        const text = named ? checked.serialize() : withName(checked.serialize(), pkg.name);
        if (!named) { checked.setProperty("name", pkg.name); checked.markSaved(); }
        const twin = (await storage.list()).some((l) => l.name === pkg.name);
        await openLanguage(await storage.create(pkg.name, text, pkg.versions),
          `Imported ${f.name}${pkg.versions.length ? ` with ${plural(pkg.versions.length, "saved version")}` : ""}` +
          `${pkg.ignored?.length ? `; left out ${plural(pkg.ignored.length, "file")} that aren't part of a language (${pkg.ignored.map((n) => n.split("/").pop()).join(", ")})` : ""}` +
          `${twin ? ` (another “${pkg.name}” is already here: you can rename one under Language › Overview)` : ""}`, checked);
      } catch (e) { msg(out, "error", `Can't import ${f.name}: ${errorText(e)}`); }
      finally { busy = false; }
    });
    fill(box,
      h("h2", {}, "Import"),
      h("p", { class: "muted" }, "Open a language saved from here: a .zip holding its parts (alphabet, spelling rules, grammar, paradigms, lexemes) and its history. It is checked, then kept in this browser."),
      h("label", { class: "file-drop" }, file, h("span", {}, "Choose a .zip file")),
      out);
  }

  // ---- Language › Overview: name and description --------------------------------------------------

  function renderDetails(box) {
    const lex = state.lex;
    const out = h("div", { class: "section-msg" });
    const name = h("input", { value: state.name, class: "grow-input" });
    const desc = h("input", { value: lex.getProperty("description") ?? "", placeholder: "optional", class: "grow-input" });
    const apply = async () => {
      const n = name.value.trim();
      if (!n) return msg(out, "error", "The name can't be empty.");
      if (n !== state.name && (await storage.list()).some((l) => l.name === n && l.id !== state.langId)) {
        return msg(out, "error", `There is already a language called “${n}” in this browser.`);
      }
      lex.setProperty("name", n);
      lex.setProperty("description", desc.value.trim() || undefined);
      state.name = n;
      changed("#info-output .details", "Saved.");
    };
    fill(box,
      h("div", { class: "toolbar" },
        h("label", { class: "grow" }, "Name", name),
        h("label", { class: "grow wide" }, "Description", desc),
        h("button", { onclick: apply }, "Save name and description")),
      out);
  }

  // ---- Language › Alphabet ------------------------------------------------------------------------

  /** The letter being edited on the Alphabet page (its spelling), or null for a new one. */
  let selectedLetter = null;
  /** After adding a letter, the form is ready (and focused) for the next one. */
  let focusLetterInput = false;

  function renderAlphabet(box) {
    const lex = state.lex;
    const orth = lex.settings().orthography ?? {};
    const graphemes = orth.graphemes ?? {};
    const letters = [...lex.orthography.alphabet];
    if (selectedLetter !== null && !(selectedLetter in graphemes)) selectedLetter = null;
    const out = h("div", { class: "section-msg" });

    /** Replace the letters; every change is kept at once (and can be undone). */
    const setLetters = (next, text) => {
      try {
        lex.setOrthography({ ...lex.settings().orthography, graphemes: next });
      } catch (e) {
        return msg(out, "error", errorText(e));
      }
      changed("#tab-alphabet", text);
    };

    // The letter form: edit the selected letter, or add a new one.
    const cur = selectedLetter !== null ? graphemes[selectedLetter] : null;
    const spell = h("input", { value: selectedLetter ?? "", class: "short letter-input", placeholder: "e.g. th" });
    const ipa = h("input", { value: cur?.ipa ?? "", class: "short ipa-input", placeholder: "e.g. θ (empty: silent)" });
    const kind = h("select", {}, h("option", { value: "consonant" }, "consonant"), h("option", { value: "vowel" }, "vowel"));
    kind.value = cur?.class ?? "consonant";
    const read = () => {
      const g = spell.value.normalize("NFC").trim();
      const p = ipa.value.normalize("NFC").trim().replace(/^[/[]|[/\]]$/g, "");
      if (!g) { msg(out, "error", "Write the letter."); return null; }
      if (/\s/.test(g)) { msg(out, "error", "A letter can't contain spaces."); return null; }
      if (!p && kind.value !== "consonant") { msg(out, "error", "Give its pronunciation (IPA); only a consonant can be silent."); return null; }
      return { g, p };
    };
    const add = () => {
      const v = read();
      if (!v) return;
      if (v.g in graphemes) return msg(out, "error", `⟨${v.g}⟩ is already in the alphabet: click it to edit it.`);
      selectedLetter = null;
      focusLetterInput = true;
      setLetters({ ...graphemes, [v.g]: { ipa: v.p, class: kind.value } }, `Added ⟨${v.g}⟩ ${v.p ? `/${v.p}/` : "(silent)"}.`);
    };
    const update = () => {
      const v = read();
      if (!v || selectedLetter === null) return;
      if (v.g !== selectedLetter && v.g in graphemes) return msg(out, "error", `⟨${v.g}⟩ is already in the alphabet.`);
      // Keep its place in the alphabet and any other properties it has.
      const next = Object.fromEntries(Object.entries(graphemes).map(([k, d]) => (k === selectedLetter ? [v.g, { ...d, ipa: v.p, class: kind.value }] : [k, d])));
      const was = selectedLetter;
      selectedLetter = v.g;
      setLetters(next, was === v.g ? `Changed ⟨${v.g}⟩.` : `Changed ⟨${was}⟩ to ⟨${v.g}⟩.`);
    };
    const remove = () => {
      if (selectedLetter === null) return;
      const { [selectedLetter]: _gone, ...rest } = graphemes;
      const was = selectedLetter;
      selectedLetter = null;
      setLetters(rest, `Removed ⟨${was}⟩.`);
    };
    for (const input of [spell, ipa]) input.addEventListener("keydown", (e) => { if (e.key === "Enter") (selectedLetter === null ? add : update)(); });
    const form = h("div", { class: "toolbar letter-form" },
      h("label", {}, "Letter", spell),
      h("label", {}, "Pronunciation (IPA)", ipa),
      h("label", {}, "Kind", kind),
      selectedLetter === null
        ? h("button", { class: "primary", onclick: add }, "Add letter")
        : [h("button", { class: "primary", onclick: update }, "Save letter"),
           h("button", { class: "danger", onclick: remove }, "Delete"),
           h("button", { onclick: add }, "Add as new letter"),
           h("button", { onclick: () => { selectedLetter = null; renderAlphabet(box); } }, "Cancel")]);

    const stress = h("select", {
      onchange: () => {
        try {
          lex.setOrthography({ ...lex.settings().orthography, stress: stress.value });
          changed("#tab-alphabet", `Stress: ${stress.selectedOptions[0].textContent}.`);
        } catch (e) { msg(out, "error", errorText(e)); }
      },
    }, STRESS.map(([v, label]) => h("option", { value: v }, label)));
    stress.value = orth.stress ?? "none";

    const group = (k, title) => {
      const rows = letters.filter(([, d]) => d.class === k);
      return rows.length
        ? h("div", {}, h("h3", {}, `${title} (${rows.length})`),
            h("div", { class: "letters" }, rows.map(([g, d]) => h("button", {
              type: "button", class: g === selectedLetter ? "letter selected" : "letter", title: "Edit",
              onclick: () => { selectedLetter = g; renderAlphabet(box); },
            }, h("strong", {}, g), h("span", { class: "ipa" }, d.ipa ? `/${d.ipa}/` : "silent")))))
        : null;
    };

    // Markdown import: a convenience for alphabets already written as tables.
    const md = h("input", { type: "file", accept: ".md,.markdown,text/markdown,text/plain" });
    md.addEventListener("change", async () => {
      const f = md.files?.[0];
      if (!f) return;
      if (letters.length && !confirm(`Replace all ${letters.length} letters with the ones in ${f.name}?`)) return;
      try {
        const read = parseAlphabet(await f.text());
        const n = Object.values(read);
        selectedLetter = null;
        setLetters(read, `Read ${plural(n.length, "letter")} from ${f.name}: ${n.filter((g) => g.class === "consonant").length} consonants, ${n.filter((g) => g.class === "vowel").length} vowels.`);
      } catch (e) { msg(out, "error", `Can't read ${f.name}: ${errorText(e)}`); }
    });

    fill(box,
      h("h2", {}, "Alphabet"),
      h("p", { class: "muted" }, "The letters of the language and how each is pronounced. Written forms are split into these letters (longest first), which gives their pronunciation, syllables and stress. Click a letter to change it."),
      form,
      out,
      letters.length ? [group("consonant", "Consonants"), group("vowel", "Vowels")] : h("p", { class: "muted" }, "No letters yet."),
      h("h3", {}, "Stress"),
      h("label", { class: "inline-select" }, stress),
      h("details", { class: "md-import" },
        h("summary", {}, "Import letters from a Markdown table…"),
        h("p", { class: "hint" }, "Reads every table with Graph and Phone columns: under a heading containing “consonant” or “vowel”, or with a Class column. Other columns are kept with each letter. This replaces all the letters; letter classes and spelling rules (Language › Spelling) stay."),
        h("label", { class: "file-drop" }, md, h("span", {}, "Choose a Markdown file"))));
    if (focusLetterInput) {
      focusLetterInput = false;
      spell.focus();
    }
  }

  /** Have the Alphabet page open with this letter in its editor. */
  const selectLetter = (letter) => { selectedLetter = letter; };

  return { renderOpen, renderNew, renderImport, renderDetails, renderAlphabet, selectLetter, saveZip, duplicate };
}
