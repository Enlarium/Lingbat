import { mergeEditor, specToRows, rowsToSpec, describeRow } from "./merges.js";
import { createCheckRunner, progressText } from "./checks.js";

// Classes tab: create and edit inflection classes (patterns) while the dictionary is open.
// The draft definition is the single source of truth: the structured fields and the JSON
// box both edit it, and the preview regenerates from it on every change.

/**
 * @param ui helpers from app.js: { state, h, fill, plural, errorText, paradigmView, save, renderAll, goToWord, CollisionError, groupCollisions }
 */
export function createClassEditor(ui) {
  const { state, h, fill, plural, errorText, paradigmView, save, renderAll, goToWord, CollisionError, groupCollisions } = ui;
  const $ = (sel) => document.querySelector(sel);
  const EMPTY = "∅";

  /** Editor state. `name` is the class being edited (null for a new one). `ready`: no problems apart from the check. */
  const ed = { name: null, draftName: "", draft: null, original: "", sample: "", allowCollisions: false, ready: false };
  /** Checks the draft against every lexeme in the background (see checks.js). */
  const checks = createCheckRunner(() => showCheck());
  /** What the running check is for: the draft as it will be saved, and the language's revision. */
  const checkKey = () => `${ed.name}\u0000${lex().revision}\u0000${JSON.stringify(cleanup(structuredClone(ed.draft)))}`;

  const lex = () => state.lex;
  const data = () => lex().settings();
  let timer;
  /** refresh() after typing pauses briefly: checking a class regenerates every word in it. */
  const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 150); };
  const isDirty = () => ed.draft !== null && (JSON.stringify(ed.draft) + ed.draftName) !== ed.original;

  // ---- helpers ------------------------------------------------------------------

  /** Patterns that extend `name`, directly or not (they can't become its parent). */
  function descendants(name) {
    const defs = data().patterns;
    const out = new Set();
    let grew = true;
    while (grew) {
      grew = false;
      for (const [n, d] of Object.entries(defs)) {
        if (!out.has(n) && (d.extends === name || out.has(d.extends))) { out.add(n); grew = true; }
      }
    }
    return out;
  }

  const parentOf = (draft) => (draft.extends ? lex().getPattern(draft.extends) : undefined);
  const posOf = (draft) => draft.pos ?? parentOf(draft)?.pos;

  /** One single-feature slot per paradigm feature, every ending empty: a starting point for a new base class. */
  function skeleton(pos) {
    const order = data().paradigms?.[pos] ?? [];
    return {
      pos,
      slots: order.map((f) => ({
        name: f, features: [f],
        affix: Object.fromEntries(lex().space.get(f).values.map((v) => [v, ""])),
      })),
    };
  }

  const showAffix = (v) => (Array.isArray(v) ? v.join(", ") : v);
  /** "a, b" -> ["a", "b"]; "∅" -> "" (an empty ending). */
  function readAffix(text) {
    const parts = text.split(",").map((t) => t.trim()).map((t) => (t === EMPTY ? "" : t));
    return parts.length > 1 ? parts : parts[0] ?? "";
  }

  function cleanup(draft) {
    for (const k of ["merge", "affix_overrides"]) {
      const obj = draft[k];
      if (!obj) continue;
      for (const [f, m] of Object.entries(obj)) if (!Object.keys(m).length) delete obj[f];
      if (!Object.keys(obj).length) delete draft[k];
    }
    if (draft.description === "") delete draft.description;
    return draft;
  }

  // ---- selecting ----------------------------------------------------------------

  function confirmDiscard() {
    return !isDirty() || confirm("Discard the changes to this class?");
  }

  function open(name) {
    if (name === ed.name && ed.draft) return;
    if (!confirmDiscard()) return;
    ed.name = name;
    ed.draftName = name;
    ed.draft = lex().patternDef(name);
    ed.original = JSON.stringify(ed.draft) + ed.draftName;
    ed.allowCollisions = false;
    const user = lex().words.find((w) => w.pattern === name);
    if (user) ed.sample = user.stem;
    render();
  }

  function startNew(base) {
    if (!confirmDiscard()) return;
    const parent = base ? lex().getPattern(base) : undefined;
    const pos = parent?.pos ?? Object.keys(data().paradigms ?? {})[0];
    let n = 1;
    const stemName = base ? `${base}_` : `${pos ?? "class"}_`;
    while (lex().getPattern(`${stemName}${n}`)) n++;
    ed.name = null;
    ed.draftName = `${stemName}${n}`;
    ed.draft = base ? { extends: base } : skeleton(pos);
    ed.original = "";
    ed.allowCollisions = false;
    render();
  }

  // ---- rendering ----------------------------------------------------------------

  function render() {
    renderList();
    const box = $("#class-editor");
    if (!lex()) return fill(box);
    if (!ed.draft) {
      return fill(box, h("p", { class: "muted" }, "Select a class to edit it, or create a new one."));
    }
    fill(box,
      h("div", { class: "word-head" },
        h("h2", {}, ed.name === null ? "New class" : ed.name),
        h("div", { class: "buttons" }, actionButtons())),
      fieldsSection(),
      usersLine(),
      h("div", { id: "class-problems" }),
      h("div", { class: "class-grid" },
        h("div", {}, h("h3", {}, "Features"), featuresSection(), h("h3", {}, "Merges"), mergesSection(), h("h3", {}, "Endings"), endingsSection(), advancedSection()),
        h("div", {}, h("h3", {}, "Preview"), sampleInput(), h("div", { id: "class-preview" }))),
    );
    refresh();
  }

  function usersLine() {
    if (ed.name === null) return null;
    const users = lex().words.filter((w) => w.pattern === ed.name);
    if (!users.length) return h("p", { class: "muted" }, "No lexemes use this class yet.");
    return h("p", { class: "class-users" }, "Lexemes: ",
      users.slice(0, 30).map((w, i) => [i ? ", " : "", h("a", { class: "word-link", onclick: () => goToWord(w.id) }, w.stem)]),
      users.length > 30 ? ` and ${users.length - 30} more` : "");
  }

  /** Parts of speech hidden by the list's filter (remembered between visits). */
  const hiddenPos = new Set(JSON.parse(localStorage.getItem("classPosHidden") ?? "[]"));

  function renderList() {
    const ul = $("#class-list");
    if (!lex()) return fill(ul);
    const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
    const all = lex().patternNames;
    const posOfName = (n) => lex().getPattern(n).pos ?? "";

    // Part-of-speech checklist (classes for any part of speech count as "any").
    const poses = [...new Set(all.map(posOfName))].sort(collator.compare);
    const shownPos = poses.filter((p) => !hiddenPos.has(p));
    fill($("#class-pos-filter .checklist-items"), poses.map((p) => h("label", { class: "inline check" },
      h("input", {
        type: "checkbox", checked: !hiddenPos.has(p),
        onchange: (e) => {
          if (e.target.checked) hiddenPos.delete(p);
          else hiddenPos.add(p);
          localStorage.setItem("classPosHidden", JSON.stringify([...hiddenPos]));
          renderList();
        },
      }), p || "any")));
    $("#class-pos-filter summary").textContent = shownPos.length === poses.length ? "All parts of speech"
      : shownPos.length ? shownPos.map((p) => p || "any").join(", ") : "No parts of speech";

    const q = $("#class-search").value.trim().toLocaleLowerCase();
    let names = all.filter((n) => !hiddenPos.has(posOfName(n)) && (!q || n.toLocaleLowerCase().includes(q)));
    names = $("#class-sort").value === "pos"
      ? names.sort((a, b) => collator.compare(posOfName(a), posOfName(b)) || collator.compare(a, b))
      : names.sort(collator.compare);
    fill(ul,
      names.length ? null : h("li", { class: "empty" }, all.length ? "No matching classes." : "No classes yet."),
      names.map((n) => {
        const p = lex().getPattern(n);
        const def = lex().patternDef(n);
        const { words } = lex().patternUsage(n);
        return h("li", { class: n === ed.name ? "selected" : "", onclick: () => open(n) },
          h("span", {}, h("strong", {}, n), def.extends ? h("span", { class: "muted" }, ` ← ${def.extends}`) : null),
          h("span", { class: "meta" }, `${p.pos ?? "any"} · ${plural(words, "lexeme")}`));
      }));
  }

  function actionButtons() {
    const isNew = ed.name === null;
    const usage = isNew ? null : lex().patternUsage(ed.name);
    const why = usage && (usage.words ? `used by ${plural(usage.words, "lexeme")}` : usage.extendedBy.length ? `other classes are based on it: ${usage.extendedBy.join(", ")}` : "");
    return [
      h("button", { class: "primary", id: "class-save", onclick: saveClass }, isNew ? "Create class" : "Save changes"),
      isNew ? h("button", { onclick: () => { ed.draft = null; ed.name = null; render(); } }, "Cancel")
        : h("button", { onclick: () => { const n = ed.name; ed.name = null; ed.draft = null; open(n); } }, "Revert"),
      isNew ? null : h("button", { onclick: () => startNew(ed.name) }, "New class based on this"),
      isNew ? null : h("button", { class: "danger", disabled: Boolean(why), title: why ? `Can't delete: ${why}` : undefined, onclick: deleteClass }, "Delete"),
    ];
  }

  function fieldsSection() {
    const d = ed.draft;
    const paradigms = Object.keys(data().paradigms ?? {});
    const exclude = ed.name ? new Set([ed.name, ...descendants(ed.name)]) : new Set();
    const bases = lex().patternNames.filter((n) => !exclude.has(n));

    const name = h("input", { value: ed.draftName, oninput: (e) => { ed.draftName = e.target.value; refreshSoon(); } });
    const base = h("select", {
      onchange: (e) => {
        const v = e.target.value;
        if (v) {
          d.extends = v;
          delete d.pos;
        } else {
          delete d.extends;
          if (!d.slots && !d.forms) Object.assign(d, skeleton(posOf(d) ?? paradigms[0]));
        }
        render();
      },
    }, h("option", { value: "" }, "— none (a base class) —"), bases.map((n) => h("option", { value: n }, n)));
    base.value = d.extends ?? "";

    const pos = h("select", {
      disabled: Boolean(d.extends),
      onchange: (e) => {
        d.pos = e.target.value;
        if (d.slots) Object.assign(d, skeleton(d.pos)); // a different paradigm needs different slots
        render();
      },
    }, paradigms.map((p) => h("option", { value: p }, p)));
    pos.value = posOf(d) ?? "";

    const desc = h("input", { value: d.description ?? "", placeholder: "optional", oninput: (e) => { d.description = e.target.value; cleanup(d); refreshSoon(); } });

    return h("div", { class: "class-fields" },
      h("label", {}, "Name", name),
      h("label", {}, "Based on", base),
      h("label", {}, d.extends ? "Part of speech (inherited)" : "Part of speech", pos),
      h("label", { class: "wide" }, "Description", desc));
  }

  /** One dropdown per feature value: its own form, or the same form as another value. */
  /** The paradigm's inflected features, for the merge editor. */
  function paradigmFeatures(d) {
    const order = data().paradigms?.[posOf(d)] ?? [];
    return order.map((f) => ({ name: f, values: lex().space.get(f).values }));
  }

  /** Merges: rows edited in place; the draft's merge spec follows. */
  function mergesSection() {
    const d = ed.draft;
    // Features the class doesn't inflect for already have a single form: nothing to merge there.
    const parentU = parentOf(d) ? [...parentOf(d).uninflected] : [];
    const uninflected = d.uninflected ?? parentU;
    const features = paradigmFeatures(d).filter((f) => !uninflected.includes(f.name));
    if (!features.length) return h("p", { class: "muted" }, "This class has no inflected features to merge.");
    const parent = parentOf(d);
    const inherited = parent
      ? [...parent.merges].flatMap(([f, table]) => [...table].flatMap(([from, rule]) => rule.options.map((o) =>
          describeRow({ feature: f, from, to: o.to, when: o.when ? [...o.when].map(([wf, vals]) => [wf, [...vals]]) : [] }))))
      : [];
    const rows = specToRows(d.merge);
    return mergeEditor({ h, fill }, {
      features, rows, inherited, allowOwnForm: Boolean(parent),
      inheritedTitle: `From ${d.extends} (a merge for the same value below replaces it):`,
      onChange: () => {
        const spec = rowsToSpec(rows);
        if (spec) d.merge = spec;
        else delete d.merge;
        refreshSoon();
      },
    });
  }

  /** Features the class doesn't inflect for, and its default intrinsic values. */
  function featuresSection() {
    const d = ed.draft;
    const features = paradigmFeatures(d);
    const parent = parentOf(d);
    const current = d.uninflected ?? (parent ? [...parent.uninflected] : []);
    const checks = features.map((f) => h("label", { class: "inline check" },
      h("input", {
        type: "checkbox", checked: current.includes(f.name),
        onchange: (e) => {
          const next = e.target.checked ? [...current, f.name] : current.filter((x) => x !== f.name);
          const same = parent && next.length === parent.uninflected.size && next.every((x) => parent.uninflected.has(x));
          if (same || (!parent && !next.length)) delete d.uninflected;
          else d.uninflected = features.map((x) => x.name).filter((x) => next.includes(x));
          render();
        },
      }), f.name));
    const intrinsic = [...(lex().intrinsicByPos[posOf(d)] ?? []), ...current.filter((f) => !(lex().intrinsicByPos[posOf(d)] ?? []).includes(f))];
    const defaults = intrinsic.map((f) => {
      const inheritedValue = parent?.intrinsicDefaults?.[f];
      const sel = h("select", {
        onchange: (e) => {
          const v = e.target.value;
          d.intrinsic ??= {};
          if (!v || v === inheritedValue) delete d.intrinsic[f];
          else d.intrinsic[f] = v;
          if (!Object.keys(d.intrinsic).length) delete d.intrinsic;
          refreshSoon();
        },
      }, h("option", { value: "" }, inheritedValue ? `${inheritedValue} (from ${d.extends})` : "no default"),
        lex().space.get(f).values.map((v) => h("option", { value: v }, v)));
      sel.value = d.intrinsic?.[f] ?? "";
      return h("label", {}, f, sel);
    });
    return h("div", { class: "class-features" },
      features.length
        ? h("div", {}, h("span", { class: "muted small" }, "Doesn't inflect for (all values share the first value's form; lexemes then have one value):"), h("div", { class: "checks" }, checks))
        : null,
      intrinsic.length
        ? h("div", {}, h("span", { class: "muted small" }, "Default intrinsic values for its lexemes:"), h("div", { class: "toolbar" }, defaults))
        : null);
  }

  /** The endings of each slot. In a class based on another, an empty box keeps the inherited ending. */
  function endingsSection() {
    const d = ed.draft;
    if (d.forms) return h("p", { class: "muted" }, "This class lists whole forms; edit them in the JSON below.");
    const own = Array.isArray(d.slots);
    const parent = parentOf(d);
    const slots = own
      ? d.slots.map((s) => ({ name: s.name ?? s.features.join("+"), features: s.features, affix: s.affix }))
      : parent?.slotTable ?? [];
    if (!slots.length) return h("p", { class: "muted" }, "No slots.");
    const hint = own
      ? h("p", { class: "hint" }, `Empty = no ending. Several endings: “a, b”.`)
      : h("p", { class: "hint" }, `Empty = inherited (shown in grey). Type ${EMPTY} for no ending. Several endings: “a, b”.`);
    return h("div", {}, hint, h("div", { class: "slots" }, slots.map((slot, si) => {
      const keys = Object.keys(slot.affix);
      return h("table", { class: "slot" },
        h("thead", {}, h("tr", {}, h("th", { colSpan: 2 }, `${slot.name}`, h("span", { class: "muted" }, ` (${slot.features.join(" + ")})`)))),
        h("tbody", {}, keys.map((k) => {
          const inheritedValue = showAffix(slot.affix[k]);
          const override = own ? undefined : d.affix_overrides?.[slot.name]?.[k];
          const value = own ? inheritedValue : override === undefined ? "" : showAffix(override) === "" ? EMPTY : showAffix(override);
          const input = h("input", {
            value, class: "affix",
            placeholder: own ? EMPTY : inheritedValue === "" ? EMPTY : inheritedValue,
            oninput: (e) => {
              const text = e.target.value.trim();
              if (own) {
                d.slots[si].affix[k] = readAffix(text);
              } else {
                d.affix_overrides ??= {};
                d.affix_overrides[slot.name] ??= {};
                if (text === "") delete d.affix_overrides[slot.name][k];
                else d.affix_overrides[slot.name][k] = readAffix(text);
                cleanup(d);
              }
              refreshSoon();
            },
          });
          return h("tr", {}, h("td", { class: "mono" }, k === "*" ? "other" : k), h("td", {}, input));
        })));
    })));
  }

  function advancedSection() {
    const area = h("textarea", {
      id: "class-json", rows: 14, spellcheck: false,
      oninput: (e) => {
        let parsed;
        try {
          parsed = JSON.parse(e.target.value);
        } catch (err) {
          return showProblems([h("div", { class: "msg error" }, `JSON: ${errorText(err)}`)]);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return showProblems([h("div", { class: "msg error" }, "JSON: the class must be an object")]);
        }
        ed.draft = parsed;
        // Re-render everything except this box, so typing isn't interrupted.
        const caret = e.target.selectionStart;
        render();
        const box = $("#class-json");
        box.value = e.target.value;
        box.focus();
        box.setSelectionRange(caret, caret);
        $("#class-advanced").open = true;
      },
    });
    return h("details", { id: "class-advanced" },
      h("summary", {}, "Everything else (JSON): slots, stems, phonology, …"),
      h("p", { class: "hint" }, "The class's own definition, exactly as saved. Edits here update the fields above."),
      area);
  }

  /** A stem to preview with: a word of this part of speech, any word, or a syllable from the alphabet. */
  function defaultSample() {
    const words = lex().words;
    const same = words.find((w) => w.pos === posOf(ed.draft)) ?? words[0];
    if (same) return same.stem;
    const letters = [...lex().orthography.alphabet];
    const c = letters.find(([, d]) => d.class === "consonant")?.[0];
    const v = letters.find(([, d]) => d.class === "vowel")?.[0];
    return c && v ? `${c}${v}${c}` : "stem";
  }

  function sampleInput() {
    if (!ed.sample) ed.sample = defaultSample();
    return h("label", {}, "Sample stem",
      h("input", { value: ed.sample, oninput: (e) => { ed.sample = e.target.value.trim(); refreshSoon(); } }));
  }

  function showProblems(items) {
    const box = $("#class-problems");
    if (box) fill(box, items);
  }

  /** Regenerate the preview, the JSON box and the warnings from the draft. */
  function refresh() {
    const json = $("#class-json");
    if (json && document.activeElement !== json) json.value = JSON.stringify(ed.draft, null, 2);
    const preview = $("#class-preview");
    const problems = [];
    const saveBtn = $("#class-save");
    let ok = true;

    const name = ed.draftName.trim();
    if (!name) { problems.push(h("div", { class: "msg error" }, "The class needs a name.")); ok = false; }
    else if (name !== ed.name && lex().getPattern(name)) { problems.push(h("div", { class: "msg error" }, `There is already a class called “${name}”.`)); ok = false; }

    try {
      const { pattern, cells } = lex().previewPattern(ed.name ?? (name || "draft"), ed.draft, { stem: ed.sample || defaultSample() });
      fill(preview, paradigmView(pattern, cells));
    } catch (e) {
      ok = false;
      problems.push(h("div", { class: "msg error" }, errorText(e)));
      fill(preview);
    }

    if (ok && ed.name !== null) {
      const { words, extendedBy } = lex().patternUsage(ed.name);
      if (words || extendedBy.length) {
        problems.push(h("p", { class: "muted" }, `Saving regenerates ${plural(words, "lexeme")} in this class${extendedBy.length ? ` and the lexemes of ${extendedBy.join(", ")}` : ""}.`));
      }
      problems.push(h("div", { id: "class-check" }));
    }
    ed.ready = ok;
    showProblems(problems);
    if (ok && ed.name !== null && isDirty()) {
      const draft = cleanup(structuredClone(ed.draft));
      const previous = checks.get(checkKey());
      if (!previous) ed.allowCollisions = false; // a new draft: "Save anyway" is asked again
      checks.run(checkKey(), () => lex().checkPatternStepwise(ed.name, draft));
    } else {
      checks.cancel();
    }
    showCheck();
  }

  /**
   * The background check's status: progress and identical forms found so far, then the
   * result. Save is possible while it runs (it then finishes the check first).
   */
  function showCheck() {
    const box = $("#class-check");
    const saveBtn = $("#class-save");
    const check = ed.draft && ed.name !== null ? checks.get(checkKey()) : null;
    let ok = ed.ready;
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
            groups.slice(0, 6).map((g) => `  ${g.words.join(" ↔ ")}: ${g.collisions.slice(0, 5).map((c) => c.occurrences[0].surface).join(", ")}${g.collisions.length > 5 ? ", …" : ""}\n`)),
            h("label", { class: "inline" },
              h("input", { type: "checkbox", checked: ed.allowCollisions, onchange: (e) => { ed.allowCollisions = e.target.checked; showCheck(); } }),
              "Save anyway"));
          if (!ed.allowCollisions) ok = false;
        }
      }
      fill(box, items);
    }
    if (saveBtn) saveBtn.disabled = !ok || (ed.name !== null && !isDirty());
  }

  // ---- saving -----------------------------------------------------------------------

  function saveClass() {
    const name = ed.draftName.trim();
    const draft = cleanup(structuredClone(ed.draft));
    try {
      if (ed.name === null) {
        lex().addPattern(name, draft);
      } else {
        if (name !== ed.name && lex().getPattern(name)) throw new Error(`There is already a class called “${name}”.`);
        if (JSON.stringify(draft) !== JSON.stringify(lex().patternDef(ed.name))) { // (not for a rename alone)
          // The background check, finished here if it hasn't yet; a new one if the language changed meanwhile.
          const check = checks.run(checkKey(), () => lex().checkPatternStepwise(ed.name, draft));
          try {
            check.apply({ allowCollisions: ed.allowCollisions });
          } catch (e) {
            if (e instanceof CollisionError) return showCheck(); // listed there, with "Save anyway"
            throw e;
          }
        }
        if (name !== ed.name) lex().renamePattern(ed.name, name);
      }
    } catch (e) {
      showProblems([h("div", { class: "msg error" }, e instanceof CollisionError ? "This change makes forms identical to other lexemes' forms. Tick “Save anyway” to save it." : errorText(e))]);
      return;
    }
    checks.cancel();
    ed.name = null;
    ed.draft = null;
    save();
    renderAll();
    open(name);
  }

  function deleteClass() {
    if (!confirm(`Delete the class “${ed.name}”?`)) return;
    try {
      lex().removePattern(ed.name);
    } catch (e) {
      return showProblems([h("div", { class: "msg error" }, errorText(e))]);
    }
    ed.name = null;
    ed.draft = null;
    save();
    renderAll();
  }

  $("#class-new").addEventListener("click", () => startNew(null));
  $("#class-sort").value = ["az", "pos"].includes(localStorage.getItem("classSort")) ? localStorage.getItem("classSort") : "az";
  $("#class-search").addEventListener("input", () => renderList());
  $("#class-sort").addEventListener("change", () => { localStorage.setItem("classSort", $("#class-sort").value); renderList(); });

  return {
    render,
    /** Forget the draft (e.g. after reloading the file). */
    reset() { checks.cancel(); ed.name = null; ed.draft = null; ed.sample = ""; },
    isDirty,
    open,
  };
}
