// Parts of speech tab: create and edit parts of speech (paradigms) and the features
// and values they use. The draft is a whole dictionary file; every action runs one of
// the library's grammar functions on it, so endings, merges and non-standard forms
// follow renames and removals. Saving replaces the grammar all-or-nothing.

import { createCheckRunner, progressText } from "./checks.js";

const RESERVED = /[=|,.*\s]/;

/**
 * @param ui helpers from app.js: { state, h, fill, plural, errorText, paradigmView, save, grammar,
 *   Lexicon, CollisionError, groupCollisions, afterGrammarChange, openClass }
 */
export function createPosEditor(ui) {
  const { state, h, fill, plural, errorText, paradigmView, save, grammar, Lexicon, CollisionError, groupCollisions, afterGrammarChange, openClass } = ui;
  const $ = (sel) => document.querySelector(sel);
  const TEMP = "__new__";

  /** `name` is the part of speech's key in the draft (TEMP for a new one). */
  const ed = { name: null, draftName: "", draft: null, original: "", isNew: false, openFeature: null, allowCollisions: false, opError: null, sample: "" };

  const lex = () => state.lex;
  /** Checks the draft against every lexeme in the background (see checks.js). */
  const checks = createCheckRunner(() => showCheck());
  /** What a check is for: the grammar as it would be saved, and the language's revision. */
  const keyFor = (file) => `${lex().revision}\u0000${JSON.stringify(file)}`;
  let checkingKey = null;
  const isDirty = () => ed.draft !== null && (ed.isNew || JSON.stringify(ed.draft) + ed.draftName !== ed.original);
  const specText = (s) => (s === undefined ? "" : typeof s === "string" ? s : Object.entries(s).map(([f, v]) => `${f}=${[].concat(v).join(",")}`).join("|"));

  function confirmDiscard() {
    return !isDirty() || confirm("Discard the changes to this part of speech?");
  }

  function discard() {
    checks.cancel();
    checkingKey = null;
    ed.name = null;
    ed.draft = null;
    ed.isNew = false;
  }

  function open(name) {
    if (name === ed.name && ed.draft && !ed.isNew) return;
    if (!confirmDiscard()) return;
    load(name);
    render();
  }

  function load(name) {
    ed.name = name;
    ed.draftName = name;
    ed.isNew = false;
    ed.draft = lex().toJSON();
    ed.revision = lex().revision;
    ed.original = JSON.stringify(ed.draft) + name;
    ed.openFeature = null;
    ed.allowCollisions = false;
    ed.opError = null;
  }

  function startNew() {
    if (!confirmDiscard()) return;
    ed.draft = grammar.addPartOfSpeech(lex().toJSON(), TEMP, []);
    ed.name = TEMP;
    ed.draftName = "";
    ed.isNew = true;
    ed.original = "";
    ed.openFeature = null;
    ed.allowCollisions = false;
    ed.opError = null;
    render();
  }

  /** Run a grammar function on the draft; an error leaves the draft as it was. */
  function apply(fn) {
    try {
      ed.draft = fn(ed.draft);
      ed.opError = null;
    } catch (e) {
      ed.opError = errorText(e);
    }
    render();
  }

  /** The language's grammar and lexemes for counting what uses a part of speech (without copying every lexeme). */
  const current = () => ({ ...lex().settings(), words: lex().words });

  /** The draft with the name change applied, if the name is usable. */
  function effective() {
    const name = ed.draftName.trim();
    return name && name !== ed.name && !RESERVED.test(name) && !ed.draft.paradigms?.[name]
      ? grammar.renamePartOfSpeech(ed.draft, ed.name, name)
      : ed.draft;
  }

  // ---- rendering -------------------------------------------------------------------

  function render() {
    renderList();
    const box = $("#pos-editor");
    if (!lex()) return fill(box);
    if (ed.draft && !ed.isNew && ed.revision !== lex().revision && !isDirty()) { // pick up changes made elsewhere (keeps the open panel)
      ed.draft = lex().toJSON();
      ed.revision = lex().revision;
      ed.original = JSON.stringify(ed.draft) + ed.name;
    }
    if (!ed.draft || !ed.draft.paradigms?.[ed.name]) {
      ed.draft = null;
      return fill(box, h("p", { class: "muted" }, "Select a part of speech to edit it, or create a new one."));
    }
    const usage = ed.isNew ? { classes: [], words: 0 } : grammar.partOfSpeechUsage(current(), ed.name);
    const why = usage.classes.length ? `used by the classes ${usage.classes.join(", ")}` : usage.words ? `used by ${plural(usage.words, "lexeme")}` : "";
    fill(box,
      h("div", { class: "word-head" },
        h("h2", {}, ed.isNew ? "New part of speech" : ed.name),
        h("div", { class: "buttons" },
          h("button", { class: "primary", id: "pos-save", onclick: saveDraft }, ed.isNew ? "Create" : "Save changes"),
          h("button", { onclick: () => { if (ed.isNew) { discard(); render(); } else { load(ed.name); render(); } } }, ed.isNew ? "Cancel" : "Revert"),
          ed.isNew ? null : h("button", { class: "danger", disabled: Boolean(why), title: why ? `Can't delete: ${why}` : undefined, onclick: deletePos }, "Delete"))),
      h("div", { class: "class-fields" },
        h("label", {}, "Name", h("input", { value: ed.draftName, placeholder: "e.g. verb", oninput: (e) => { ed.draftName = e.target.value; refreshSoon(); } }))),
      ed.isNew ? null : h("p", { class: "class-users" },
        usage.classes.length ? ["Classes: ", usage.classes.map((c, i) => [i ? ", " : "", h("a", { class: "word-link", onclick: () => openClass(c) }, c)]), " · "] : "No classes yet · ",
        plural(usage.words, "lexeme")),
      ed.opError ? h("div", { class: "msg error" }, ed.opError) : null,
      h("div", { id: "pos-problems" }),
      h("div", { class: "pos-stack" },
        h("div", {}, h("h3", {}, "Inflected features, in order"), featuresTable(), h("h3", {}, "Intrinsic features"), intrinsicTable(), addFeatureRow()),
        h("div", {}, h("h3", {}, "Preview"), h("div", { id: "pos-preview" }))),
    );
    refresh();
  }

  function renderList() {
    const ul = $("#pos-list-side");
    if (!lex()) return fill(ul);
    const file = current();
    const names = Object.keys(file.paradigms ?? {});
    fill(ul,
      names.length ? null : h("li", { class: "empty" }, "No parts of speech yet."),
      names.map((p) => {
        const u = grammar.partOfSpeechUsage(file, p);
        return h("li", { class: p === ed.name ? "selected" : "", onclick: () => open(p) },
          h("strong", {}, p),
          h("span", { class: "meta" }, `${plural(u.classes.length, "class", "classes")} · ${plural(u.words, "lexeme")}`));
      }));
  }

  function featuresTable() {
    const order = ed.draft.paradigms[ed.name];
    if (!order.length) return h("p", { class: "muted" }, "No features yet: every lexeme has a single form.");
    const others = (f) => Object.entries(ed.draft.paradigms).filter(([p, o]) => p !== ed.name && o.includes(f)).map(([p]) => p);
    return h("table", { class: "pos-features" }, h("tbody", {}, order.flatMap((f, i) => {
      const def = ed.draft.features[f];
      const shared = others(f);
      const row = h("tr", { class: ed.openFeature === f ? "open" : "" },
        h("td", { class: "order" },
          h("button", { title: "Move up", disabled: i === 0, onclick: () => apply((d) => grammar.moveParadigmFeature(d, ed.name, f, i - 1)) }, "↑"),
          h("button", { title: "Move down", disabled: i === order.length - 1, onclick: () => apply((d) => grammar.moveParadigmFeature(d, ed.name, f, i + 1)) }, "↓")),
        h("td", {}, h("a", { class: "word-link feature-name", onclick: () => { ed.openFeature = ed.openFeature === f ? null : f; render(); } }, f)),
        h("td", {}, def.values.join(" · "),
          def.applies_when ? h("div", { class: "muted small" }, `only when ${specText(def.applies_when)}`) : null,
          shared.length ? h("div", { class: "muted small" }, `also in ${shared.join(", ")}`) : null),
        h("td", { class: "actions" },
          h("button", { title: "Lexemes have one value of it instead of a form for each", onclick: () => apply((d) => grammar.setFeatureRole(d, ed.name, f, "intrinsic")) }, "Make intrinsic"),
          h("button", { onclick: () => apply((d) => grammar.removeParadigmFeature(d, ed.name, f)) }, "Remove")));
      return ed.openFeature === f ? [row, h("tr", { class: "feature-panel" }, h("td", { colSpan: 4 }, featurePanel(f, shared)))] : [row];
    })));
  }

  /** Features the lexemes of this part of speech have one value of (e.g. a noun's gender). */
  function intrinsicTable() {
    const list = ed.draft.intrinsic?.[ed.name] ?? [];
    if (!list.length) return h("p", { class: "muted" }, "None: its lexemes have no fixed features.");
    return h("table", { class: "pos-features" }, h("tbody", {}, list.flatMap((f) => {
      const def = ed.draft.features[f];
      const row = h("tr", { class: ed.openFeature === f ? "open" : "" },
        h("td", { class: "order" }),
        h("td", {}, h("a", { class: "word-link feature-name", onclick: () => { ed.openFeature = ed.openFeature === f ? null : f; render(); } }, f)),
        h("td", {}, def.values.join(" · ")),
        h("td", { class: "actions" },
          h("button", { title: "Lexemes get a form for each value", onclick: () => apply((d) => grammar.setFeatureRole(d, ed.name, f, "inflected")) }, "Make inflected"),
          h("button", { onclick: () => apply((d) => grammar.setFeatureRole(d, ed.name, f, "none")) }, "Remove")));
      return ed.openFeature === f ? [row, h("tr", { class: "feature-panel" }, h("td", { colSpan: 4 }, featurePanel(f, [])))] : [row];
    })));
  }

  /** Values and condition of one feature. Features are shared, so this changes every part of speech using it. */
  function featurePanel(f, shared) {
    const def = ed.draft.features[f];
    const newValue = h("input", { placeholder: "new value", class: "short" });
    const copyFrom = h("select", {}, def.values.map((v) => h("option", { value: v }, v)));
    return h("div", {},
      shared.length ? h("p", { class: "hint" }, `Shared with ${shared.join(", ")}: changes here apply there too.`) : null,
      h("div", { class: "toolbar" },
        h("label", {}, "Feature name",
          h("input", { value: f, class: "short", onchange: (e) => { const to = e.target.value.trim(); apply((d) => grammar.renameFeature(d, f, to)); if (!ed.opError) ed.openFeature = to; render(); } })),
        h("label", {}, "Only when (e.g. person=1|number=du,pl)",
          h("input", { value: specText(def.applies_when), placeholder: "always", onchange: (e) => apply((d) => grammar.setAppliesWhen(d, f, e.target.value.trim() || undefined)) }))),
      h("div", { class: "values" },
        def.values.map((v) => h("span", { class: "value-chip" },
          h("input", { value: v, class: "short", title: "Rename (changes endings, merges and non-standard forms too)", onchange: (e) => apply((d) => grammar.renameValue(d, f, v, e.target.value.trim())) }),
          h("button", { title: `Remove ${v}: its endings, merges and non-standard forms go too`, onclick: () => apply((d) => grammar.removeValue(d, f, v)) }, "×")))),
      h("div", { class: "toolbar" },
        h("label", {}, "Add a value", newValue),
        h("label", {}, "Endings copied from", copyFrom),
        h("button", { onclick: () => apply((d) => grammar.addValue(d, f, newValue.value.trim(), copyFrom.value)) }, "Add")));
  }

  function addFeatureRow() {
    const order = ed.draft.paradigms[ed.name];
    const intrinsic = ed.draft.intrinsic?.[ed.name] ?? [];
    const unused = Object.keys(ed.draft.features ?? {}).filter((f) => !order.includes(f) && !intrinsic.includes(f));
    const role = h("select", {}, h("option", { value: "inflected" }, "inflected"), h("option", { value: "intrinsic" }, "intrinsic"));
    const pick = h("select", {}, unused.map((f) => h("option", { value: f }, f)), h("option", { value: "" }, "a new feature…"));
    const name = h("input", { placeholder: "name", class: "short" });
    const values = h("input", { placeholder: "values, e.g. a, b, c" });
    const newFields = h("span", { class: "new-feature", hidden: unused.length > 0 }, name, values);
    pick.addEventListener("change", () => { newFields.hidden = pick.value !== ""; });
    return h("div", { class: "toolbar add-feature" },
      h("label", {}, "Add a feature", pick), newFields, h("label", {}, "as", role),
      h("button", {
        onclick: () => apply((d) => {
          let next = d;
          let f = pick.value;
          if (!f) {
            f = name.value.trim();
            next = grammar.addFeature(d, f, values.value.split(",").map((v) => v.trim()).filter(Boolean));
          }
          return grammar.setFeatureRole(next, ed.name, f, role.value);
        }),
      }, "Add"),
      h("p", { class: "hint" }, "Inflected: each lexeme has a form for every value; each base class of this part of speech gets a slot with empty endings to fill in under Inflection classes. Intrinsic: each lexeme has one value (like a noun's gender), chosen in the lexeme editor. Features not listed don't apply."));
  }

  // ---- checking and preview ----------------------------------------------------------

  let timer;
  const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 150); };

  function refresh() {
    const problems = [];
    let ok = !ed.opError;
    const name = ed.draftName.trim();
    if (!name) { problems.push(h("div", { class: "msg error" }, "The part of speech needs a name.")); ok = false; }
    else if (RESERVED.test(name)) { problems.push(h("div", { class: "msg error" }, "Names can't contain = | , . * or spaces.")); ok = false; }
    else if (name !== ed.name && ed.draft.paradigms?.[name]) { problems.push(h("div", { class: "msg error" }, `There is already a part of speech called “${name}”.`)); ok = false; }

    const preview = $("#pos-preview");
    let candidate = null;
    let file = null;
    try {
      file = effective();
      candidate = new Lexicon(file, { deferForms: true }); // only the sample lexeme's forms are needed
    } catch (e) {
      ok = false;
      problems.push(h("div", { class: "msg error" }, errorText(e)));
    }
    if (!ed.isNew && isDirty() && ok) {
      const u = grammar.partOfSpeechUsage(current(), ed.name);
      if (u.classes.length || u.words) problems.push(h("p", { class: "muted" }, `Saving regenerates ${plural(u.classes.length, "class", "classes")} and ${plural(u.words, "lexeme")}.`));
    }
    problems.push(h("div", { id: "pos-check" }));
    fill($("#pos-problems"), problems);
    ed.ready = ok;
    // Every lexeme is checked in the background; the result shows in #pos-check as it comes.
    if (ok && isDirty()) {
      const key = keyFor(file);
      if (!checks.get(key)) ed.allowCollisions = false; // a new draft: "Save anyway" is asked again
      checkingKey = key;
      checks.run(key, () => lex().checkGrammarStepwise(file));
    } else {
      checkingKey = null;
      checks.cancel();
    }
    showCheck();
    if (preview) fill(preview, candidate ? previewOf(candidate, name && !RESERVED.test(name) ? name : ed.name) : null);
  }

  /** The background check's status: progress and identical forms so far, then the result. */
  function showCheck() {
    const box = $("#pos-check");
    const btn = $("#pos-save");
    const check = checkingKey ? checks.get(checkingKey) : null;
    let ok = Boolean(ed.ready);
    if (box) {
      const items = [];
      if (check) {
        const collisions = check.collisions;
        if (check.error) {
          ok = false;
          items.push(h("div", { class: "msg error" }, errorText(check.error)));
        } else if (!check.done) {
          items.push(h("p", { class: "muted" }, progressText(check, plural), collisions.length ? ` ${plural(collisions.length, "identical form")} so far.` : ""));
        }
        if (collisions.length && !check.error) {
          const groups = groupCollisions(collisions);
          items.push(h("div", { class: "msg warn" },
            `This change makes ${plural(collisions.length, "form")} identical to other lexemes' forms${check.done ? "" : " (so far)"}:\n`,
            groups.slice(0, 6).map((g) => `  ${g.words.join(" ↔ ")}: ${g.collisions.slice(0, 5).map((c) => c.occurrences[0].surface).join(", ")}\n`)),
            h("label", { class: "inline" },
              h("input", { type: "checkbox", checked: ed.allowCollisions, onchange: (e) => { ed.allowCollisions = e.target.checked; showCheck(); } }),
              "Save anyway"));
          if (!ed.allowCollisions) ok = false;
        }
      }
      fill(box, items);
    }
    if (btn) btn.disabled = !ok || !isDirty();
  }

  /** A sample word's forms under the draft, or the number of forms per word. */
  function previewOf(candidate, pos) {
    const order = candidate.settings().paradigms?.[pos] ?? [];
    const cells = candidate.space.enumerate(order).length;
    const before = ed.isNew ? null : lex().space.enumerate(lex().settings().paradigms?.[ed.name] ?? []).length;
    const count = h("p", { class: "muted" }, before !== null && before !== cells ? `${before} → ${cells} forms per lexeme.` : `${plural(cells, "form")} per lexeme.`);
    const words = candidate.words.filter((w) => w.pos === pos);
    if (!words.length) return [count, h("p", { class: "muted" }, "No lexemes to preview yet.")];
    const w = words.find((x) => x.stem === ed.sample) ?? words[0];
    // Up to 200 to choose from (and the one shown), so a large language's list stays usable.
    const choices = words.length > 200 ? [...new Set([w, ...words.slice(0, 200)])] : words;
    const pick = h("select", { onchange: (e) => { ed.sample = e.target.value; refresh(); } }, choices.map((x) => h("option", { value: x.stem }, x.label)));
    pick.value = w.stem;
    return [count, h("label", {}, "Sample lexeme", pick), paradigmView(candidate.getPattern(w.pattern), candidate.paradigm(w.id))];
  }

  // ---- saving ----------------------------------------------------------------------------

  function saveDraft() {
    const name = ed.draftName.trim();
    try {
      // The background check, finished here if it hasn't yet; a new one if the language changed meanwhile.
      const file = effective();
      checkingKey = keyFor(file); // (a new key if the language changed since: a new check)
      checks.run(checkingKey, () => lex().checkGrammarStepwise(file)).apply({ allowCollisions: ed.allowCollisions });
    } catch (e) {
      if (e instanceof CollisionError) return showCheck(); // listed there, with "Save anyway"
      fill($("#pos-problems"), h("div", { class: "msg error" }, e instanceof CollisionError ? "This change makes forms identical to other lexemes' forms. Tick “Save anyway” to save it." : errorText(e)));
      return;
    }
    discard();
    save();
    afterGrammarChange();
    open(name);
  }

  function deletePos() {
    if (!confirm(`Delete the part of speech “${ed.name}”?`)) return;
    try {
      lex().replaceGrammar(grammar.removePartOfSpeech(lex().toJSON(), ed.name));
    } catch (e) {
      return fill($("#pos-problems"), h("div", { class: "msg error" }, errorText(e)));
    }
    discard();
    save();
    afterGrammarChange();
  }

  $("#pos-new").addEventListener("click", startNew);

  return { render, isDirty, discard, reset: discard, open };
}
