// Spelling rules editor (Language › Spelling): letter classes and the rules over them.
// The draft is { letter_classes, spelling_rules } from the orthography; saving
// replaces them with Lexicon.setOrthography.

const KINDS = [
  ["only", "can only be at", "position"],
  ["never", "can't be at", "position"],
  ["followed_by", "must be followed by", "letters"],
  ["not_followed_by", "can't be followed by", "letters"],
  ["preceded_by", "must come after", "letters"],
  ["not_preceded_by", "can't come after", "letters"],
];
const POSITION_LABELS = { initial: "the start of a word", medial: "inside a word", final: "the end of a word" };
const SELECTOR_FIELDS = ["class", "graphemes", "spelling", "sound"];

/**
 * @param ui helpers from app.js: { state, h, fill, plural, errorText, save, renderAll, Orthography, BUILT_IN_CLASSES }
 */
export function createSpellingEditor(ui) {
  const { state, h, fill, plural, errorText, save, renderAll, Orthography, BUILT_IN_CLASSES } = ui;
  const ed = { draft: null, original: "" };
  const lex = () => state.lex;
  const isDirty = () => ed.draft !== null && JSON.stringify(ed.draft) !== ed.original;
  let box = null;

  function load() {
    const o = lex().settings().orthography ?? {};
    ed.draft = { letter_classes: structuredClone(o.letter_classes ?? {}), spelling_rules: structuredClone(o.spelling_rules ?? []) };
    ed.original = JSON.stringify(ed.draft);
  }

  /** The orthography with the draft's classes and rules, or an error. */
  /** The orthography with the draft rules: the language's own when unchanged, else one per draft (it remembers its checks). */
  let last = { key: "", orth: null };
  function candidate() {
    if (!isDirty()) return lex().orthography;
    const o = lex().settings().orthography ?? {};
    const def = { ...o, letter_classes: ed.draft.letter_classes, spelling_rules: ed.draft.spelling_rules };
    const key = JSON.stringify(def);
    if (last.key !== key) last = { key, orth: new Orthography(def) };
    return last.orth;
  }

  const classNames = () => [...BUILT_IN_CLASSES, ...Object.keys(ed.draft.letter_classes)];

  // ---- a letter reference: one or more class names, or specific letters -----------------

  function refEditor(value, onChange) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (keys.length === 1 && keys[0] === "graphemes") {
        const input = h("input", { class: "short", value: value.graphemes.join(" "), placeholder: "letters, e.g. h ẁ",
          oninput: (e) => onChange({ graphemes: e.target.value.split(/\s+/).filter(Boolean) }, false) });
        return h("span", { class: "ref" }, input, h("a", { class: "word-link small", onclick: () => onChange("letter", true) }, "use classes"));
      }
      return h("code", { class: "small", title: "Edit this in the JSON file" }, JSON.stringify(value));
    }
    const names = Array.isArray(value) ? value : [value];
    const pack = (list) => (list.length === 1 ? list[0] : list);
    const options = (current) => [
      ...classNames().filter((n) => n === current || !names.includes(n)).map((n) => h("option", { value: n }, n)),
      h("option", { value: "__letters" }, "specific letters…"),
    ];
    const pickers = names.map((n, i) => {
      const s = h("select", {
        onchange: (e) => {
          if (e.target.value === "__letters") return onChange({ graphemes: [] }, true);
          const next = [...names];
          next[i] = e.target.value;
          onChange(pack(next), true);
        },
      }, options(n));
      s.value = n;
      return h("span", { class: "chip" }, s,
        names.length > 1 ? h("button", { title: "Remove", onclick: () => onChange(pack(names.filter((_, j) => j !== i)), true) }, "×") : null);
    });
    const spare = classNames().filter((n) => !names.includes(n));
    const add = spare.length
      ? h("select", { class: "add-ref", onchange: (e) => { if (e.target.value) onChange([...names, e.target.value], true); } },
          h("option", { value: "" }, "+ or…"), spare.map((n) => h("option", { value: n }, n)))
      : null;
    return h("span", { class: "ref" }, pickers, add);
  }

  // ---- rendering ----------------------------------------------------------------------

  function render(container) {
    box = container;
    if (!lex()) return fill(box);
    if (!ed.draft || !isDirty()) load();
    if (!lex().orthography.hasAlphabet) {
      return fill(box, h("div", { class: "msg warn" }, "This dictionary has no alphabet yet. Import one under File › Alphabet; then letter classes and spelling rules can be set here."));
    }
    const classes = ed.draft.letter_classes;
    const rules = ed.draft.spelling_rules;

    const classRows = Object.entries(classes).map(([name, sel]) => {
      const set = (k, v) => {
        if (v === "" || (Array.isArray(v) && !v.length)) delete sel[k];
        else sel[k] = v;
        refreshSoon();
      };
      const custom = Object.keys(sel).filter((k) => !SELECTOR_FIELDS.includes(k));
      return h("tr", {},
        h("td", {}, h("input", {
          value: name, class: "short",
          onchange: (e) => renameClass(name, e.target.value.trim()),
        })),
        h("td", {}, (() => {
          const s = h("select", { onchange: (e) => set("class", e.target.value) },
            h("option", { value: "" }, "any"), h("option", { value: "consonant" }, "consonant"), h("option", { value: "vowel" }, "vowel"));
          s.value = sel.class ?? "";
          return s;
        })()),
        h("td", {}, h("input", { class: "short", value: (sel.graphemes ?? []).join(" "), placeholder: "any", oninput: (e) => set("graphemes", e.target.value.split(/\s+/).filter(Boolean)) })),
        h("td", {}, h("input", { class: "short mono", value: sel.spelling ?? "", placeholder: "e.g. ^[ɛꞁ] or \\u0326", oninput: (e) => set("spelling", e.target.value) })),
        h("td", {}, h("input", { class: "short mono", value: sel.sound ?? "", placeholder: "e.g. ^ʔ?h", oninput: (e) => set("sound", e.target.value) })),
        h("td", { class: "members", "data-class": name }, custom.length ? h("span", { class: "muted small" }, `also: ${custom.join(", ")}`) : null),
        h("td", {}, h("button", { title: `Delete ${name}`, onclick: () => { delete classes[name]; render(box); } }, "×")));
    });

    const ruleRows = rules.map((r, i) => {
      const kind = KINDS.find(([k]) => r[k] !== undefined)?.[0] ?? "only";
      const kindSel = h("select", {
        onchange: (e) => {
          const next = e.target.value;
          const isPos = KINDS.find(([k]) => k === next)[2] === "position";
          const old = r[kind];
          for (const [k] of KINDS) delete r[k];
          r[next] = isPos ? (typeof old === "string" && POSITION_LABELS[old] ? old : "initial") : (typeof old === "string" && !POSITION_LABELS[old] ? old : "vowel");
          render(box);
        },
      }, KINDS.map(([k, label]) => h("option", { value: k }, label)));
      kindSel.value = kind;
      const isPos = KINDS.find(([k]) => k === kind)[2] === "position";
      const target = isPos
        ? (() => {
            const s = h("select", { onchange: (e) => { r[kind] = e.target.value; refreshSoon(); } },
              Object.entries(POSITION_LABELS).map(([v, label]) => h("option", { value: v }, label)));
            s.value = r[kind];
            return s;
          })()
        : refEditor(r[kind], (v, rerender) => { r[kind] = v; rerender ? render(box) : refreshSoon(); });
      return h("tr", {},
        h("td", {}, refEditor(r.letters, (v, rerender) => { r.letters = v; rerender ? render(box) : refreshSoon(); })),
        h("td", {}, kindSel),
        h("td", {}, target),
        h("td", {}, h("input", { class: "message", value: r.message ?? "", "data-rule": i, oninput: (e) => { if (e.target.value) r.message = e.target.value; else delete r.message; refreshSoon(); } })),
        h("td", { class: "count", "data-rule": i }),
        h("td", {}, h("button", { title: "Delete this rule", onclick: () => { rules.splice(i, 1); render(box); } }, "×")));
    });

    fill(box,
      h("div", { class: "word-head" },
        h("h2", {}, "Spelling rules"),
        h("div", { class: "buttons" },
          h("button", { class: "primary", id: "spelling-save", onclick: saveDraft }, "Save rules"),
          h("button", { onclick: () => { load(); render(box); } }, "Revert"))),
      h("div", { id: "spelling-problems" }),
      h("h3", {}, "Letter classes"),
      h("p", { class: "hint" }, `Named sets of letters. “letter”, “consonant” and “vowel” are built in. A letter belongs to a class when it matches every field filled in: “Spelling matches” and “Sound matches” are regular expressions, tested against the letter written decomposed (base letter, then its marks) and against its IPA.`),
      h("table", { class: "spelling-classes" },
        h("thead", {}, h("tr", {}, ["Name", "Kind", "Letters", "Spelling matches", "Sound matches", "Members", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, classRows.length ? classRows : h("tr", {}, h("td", { colSpan: 7, class: "muted" }, "No classes of your own yet.")))),
      h("button", { onclick: addClass }, "Add a class"),
      h("h3", {}, "Rules"),
      h("p", { class: "hint" }, "Each rule checks every occurrence of its letters in every form. Leave the message empty to use the generated description."),
      h("table", { class: "spelling-rules" },
        h("thead", {}, h("tr", {}, ["Letters", "", "", "Message", "Forms breaking it", ""].map((t) => h("th", {}, t)))),
        h("tbody", {}, ruleRows.length ? ruleRows : h("tr", {}, h("td", { colSpan: 6, class: "muted" }, "No rules yet.")))),
      h("button", { onclick: () => { rules.push({ letters: "letter", only: "medial" }); render(box); } }, "Add a rule"));
    refresh();
  }

  function addClass() {
    let n = 1;
    while (ed.draft.letter_classes[`class ${n}`]) n++;
    ed.draft.letter_classes[`class ${n}`] = {};
    render(box);
  }

  /** Rename a class, and every rule that refers to it. */
  function renameClass(from, to) {
    const classes = ed.draft.letter_classes;
    if (!to || to === from) return render(box);
    if (classes[to] || BUILT_IN_CLASSES.includes(to)) {
      fill(box.querySelector("#spelling-problems"), h("div", { class: "msg error" }, `There is already a class called “${to}”.`));
      return;
    }
    ed.draft.letter_classes = Object.fromEntries(Object.entries(classes).map(([k, v]) => [k === from ? to : k, v]));
    const swap = (ref) => (ref === from ? to : Array.isArray(ref) ? ref.map((x) => (x === from ? to : x)) : ref);
    for (const r of ed.draft.spelling_rules) {
      r.letters = swap(r.letters);
      for (const [k] of KINDS) if (r[k] !== undefined) r[k] = swap(r[k]);
    }
    render(box);
  }

  // ---- checking -------------------------------------------------------------------------

  let timer;
  const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refresh, 200); };

  function refresh() {
    if (!box || !ed.draft) return;
    const problems = box.querySelector("#spelling-problems");
    const btn = box.querySelector("#spelling-save");
    let orth;
    try {
      orth = candidate();
    } catch (e) {
      fill(problems, h("div", { class: "msg error" }, errorText(e)));
      if (btn) btn.disabled = true;
      return;
    }
    fill(problems, isDirty() ? h("p", { class: "muted" }, "Not saved yet. The counts below are for these rules.") : null);
    if (btn) btn.disabled = !isDirty();
    for (const td of box.querySelectorAll("td.members")) {
      const members = orth.spelling.members(td.dataset.class, orth.alphabet);
      const extra = td.querySelector(".muted");
      fill(td, members.length > 24 ? `${members.slice(0, 24).join(" ")} … (${members.length})` : members.join(" ") || h("span", { class: "muted" }, "none"), extra);
    }
    countRules(orth);
    const texts = orth.spelling.descriptions;
    for (const input of box.querySelectorAll("input.message")) input.placeholder = `⟨…⟩ ${texts[Number(input.dataset.rule)] ?? ""}`;
  }

  // ---- how many forms break each rule: counted in the background, a little at a time ----

  let counting = null; // { orth, revision, job, timer }

  function countRules(orth) {
    if (counting && counting.orth === orth && counting.revision === lex().revision) return drawCounts();
    clearTimeout(counting?.timer);
    const job = lex().spellingProblemsStepwise(orth);
    const mine = { orth, revision: lex().revision, job, timer: 0 };
    counting = mine;
    const tick = () => {
      if (counting !== mine) return;
      const done = job.step(12);
      drawCounts();
      if (!done) mine.timer = setTimeout(tick, 0);
    };
    tick();
  }

  function drawCounts() {
    if (!box || !counting) return;
    const { job, orth } = counting;
    const counts = new Array(orth.spelling.size).fill(0);
    for (const f of job.found) for (const p of f.problems) if (typeof p.rule === "number") counts[p.rule]++;
    const pct = job.progress.total ? Math.floor((100 * job.progress.done) / job.progress.total) : 0;
    for (const td of box.querySelectorAll("td.count")) {
      const n = counts[Number(td.dataset.rule)] ?? 0;
      if (!job.done) fill(td, n ? h("span", { class: "tag bad" }, `${plural(n, "form")} so far`) : h("span", { class: "muted" }, `checking… ${pct}%`));
      else if (job.error) fill(td, h("span", { class: "muted" }, "?"));
      else fill(td, n ? h("span", { class: "tag bad" }, plural(n, "form")) : h("span", { class: "muted" }, "none"));
    }
  }

  function saveDraft() {
    try {
      const o = lex().settings().orthography ?? {};
      lex().setOrthography({ ...o, letter_classes: ed.draft.letter_classes, spelling_rules: ed.draft.spelling_rules });
    } catch (e) {
      return fill(box.querySelector("#spelling-problems"), h("div", { class: "msg error" }, errorText(e)));
    }
    save();
    ed.draft = null;
    renderAll();
  }

  return { render, isDirty, reset: () => { ed.draft = null; } };
}
