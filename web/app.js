// Web interface. Everything runs here with the library itself; the server only loads and saves the file.

import {
  Lexicon, DictionaryError, CollisionError, grammar, statisticsStepwise, Orthography, BUILT_IN_CLASSES, parseAlphabet,
  packLanguage, unpackLanguage, slug, undoTarget, readChain, versionText, describeChanges, formatStatistics, groupCollisions,
  formatMerges, searchSettings, groupCells, labelName, labelSpec,
} from "./lib/index.js";
import { createClassEditor } from "./classes.js";
import { createPosEditor } from "./pos.js";
import { createFileManager } from "./files.js";
import { createSpellingEditor } from "./spelling.js";
import { storage, ConflictError } from "./storage.js";
import { mergeEditor, specToRows, rowsToSpec, describeRow } from "./merges.js";

// ---- state -----------------------------------------------------------------

const state = {
  lex: /** @type {Lexicon|null} */ (null),
  langId: /** @type {string|null} */ (null), // the open language, in this browser's storage
  rev: 0,                   // its revision this page is based on
  downloadedRev: /** @type {number|null} */ (null), // the revision last saved to the user's computer
  name: "",
  selectedId: /** @type {number|null} */ (null),
  editingId: /** @type {number|null} */ (null),
  tab: "",
  lastTab: "words",
  filters: new Map(),       // pattern name -> { values: Map<feature, value>, row }
  layout: localStorage.getItem("paradigmLayout") === "list" ? "list" : "table",
};

const $ = (sel) => document.querySelector(sel);

/** Tiny element builder. Strings become text nodes, so data is never parsed as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k in el && !k.includes("-")) el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

/** Replace an element's children; like h(), takes nested arrays and skips null/false. */
function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

/** Tooltip attributes for written forms: their IPA (if the dictionary has an alphabet) and notes. */
function tip(forms, notes = []) {
  const orth = state.lex?.orthography;
  const ipa = orth?.hasAlphabet
    ? forms.map((f) => {
        const t = orth.transcribe(f);
        return { form: f, ipa: t.ipa, unknown: t.unknown };
      })
    : [];
  const unknown = [...new Set(ipa.flatMap((t) => t.unknown))];
  if (unknown.length) notes = [...notes, `not in the alphabet: ${unknown.join(" ")}`];
  return {
    "data-ipa": ipa.length ? JSON.stringify(ipa.map(({ form, ipa }) => [form, ipa])) : undefined,
    "data-notes": notes.length ? notes.join("\n") : undefined,
  };
}

const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const lines = (text) => text.split("\n").map((t) => t.trim()).filter(Boolean);
const errorText = (e) => (e instanceof Error ? e.message : String(e));

// ---- loading and saving ----------------------------------------------------

/** Show the open language. `checked`: its Lexicon, when it has just been checked (an import), so it isn't read again. */
async function load(checked) {
  hideBanner();
  const rec = state.langId ? await storage.get(state.langId) : null;
  if (!rec) {
    if (state.langId) showBanner("That language is no longer in this browser.", [["Choose another", () => showTab("open")]]);
    state.langId = null;
    state.lex = null;
    $("#file-name").textContent = "(no language open)";
    $("#undo-btn").disabled = true;
    $("#history-btn").disabled = true;
    document.title = "Lingbat";
    setStatus("");
    updateSaveButton();
    renderAll();
    showTab("open");
    return;
  }
  try {
    // A kept language was checked when it was kept: open it at once and work out its forms meanwhile.
    state.lex = checked ?? Lexicon.fromJSON(rec.text, { deferForms: true });
  } catch (e) {
    state.lex = null;
    showBanner(`Can't open ${rec.name}: ${errorText(e)}`, [["Choose another", () => showTab("open")]]);
    setStatus("");
    renderAll();
    return;
  }
  state.name = rec.name;
  state.rev = rec.rev;
  state.downloadedRev = rec.downloadedRev;
  $("#file-name").textContent = rec.name;
  $("#history-btn").disabled = false;
  document.title = `${rec.name} · Lingbat`;
  const data = { name: rec.name };
  // (A language just checked was kept in the current format, whatever it was read from.)
  if (!checked && state.lex.loadedVersion === 1) {
    showBanner(`${data.name} is in the Python version's format. It will be rewritten in format 2 on the first change, after which the Python script can no longer read it.`);
    $("#banner").style.background = "var(--warn-soft)";
    $("#banner").style.color = "var(--warn)";
  }
  if (state.selectedId !== null && !state.lex.getWord(state.selectedId)) state.selectedId = null;
  state.editingId = null;
  resetForm();
  classes.reset();
  posEditor.reset();
  spellingEditor.reset();
  state.filters.clear();
  setStatus("Kept in this browser", "ok");
  updateSaveButton();
  renderAll();
  refreshUndo();
  workOnForms();
}

/**
 * Work out the open language's forms a little at a time, between other work, showing
 * progress; then redraw what was waiting for them. Anything that needs them all
 * before this finishes (collisions, statistics, a change) finishes them itself.
 */
function workOnForms() {
  const lex = state.lex;
  if (!lex || !lex.pendingForms) {
    $("#forms-progress").hidden = true; // (it may still show the previous language's)
    return;
  }
  const total = lex.pendingForms;
  const step = () => {
    if (state.lex !== lex) return; // another language was opened
    const t = performance.now();
    try {
      while (lex.pendingForms && performance.now() - t < 12) lex.workOnForms(25);
    } catch (e) {
      showBanner(`A lexeme's forms can't be made: ${errorText(e)}`);
      return;
    }
    if (lex.pendingForms) {
      $("#forms-progress").hidden = false;
      $("#forms-progress").textContent = `Loading forms… ${Math.floor(100 * (total - lex.pendingForms) / total)}%`;
      setTimeout(step, 0);
    } else {
      $("#forms-progress").hidden = true;
      formsReady();
    }
  };
  step();
}

/** Forms finished: redraw what showed a "still working" note. */
function formsReady() {
  if (["words", "collisions", "stats", "search"].includes(state.tab)) renderTab();
  if ($("#filter-identical").checked || $("#filter-spelling").checked) renderWordList();
}

/**
 * While the open language's forms are still being worked out (see workOnForms), show
 * that in `box` instead of waiting for them; formsReady() redraws the page. True if so.
 */
function waitingForForms(box) {
  const lex = state.lex;
  if (!lex?.pendingForms) return false;
  const pct = Math.floor(100 * (1 - lex.pendingForms / Math.max(lex.wordCount, 1)));
  fill(box, h("p", { class: "muted" }, `Loading forms… ${pct}%`));
  return true;
}

/**
 * Run a stepwise job (see the library's Stepwise) for the page in `box`: progress meanwhile,
 * then done(result). Starting another job for the same box drops this one.
 */
const jobs = new Map();
function runJob(box, job, label, done, tag = "p") {
  const mine = {};
  const lex = state.lex;
  jobs.set(box, mine);
  const tick = () => {
    if (jobs.get(box) !== mine || state.lex !== lex) return; // replaced, or another language was opened
    if (!job.step(12)) {
      const { done: n, total } = job.progress;
      fill(box, h(tag, { class: tag === "li" ? "empty" : "muted" }, total ? `${label}… ${Math.floor((100 * n) / total)}%` : `${label}…`));
      setTimeout(tick, 0);
      return;
    }
    jobs.delete(box);
    if (job.error) fill(box, h(tag === "li" ? "li" : "div", { class: "msg error" }, errorText(job.error)));
    else done(job.result);
  };
  tick();
}

let saving = Promise.resolve();

/**
 * Keep every change: the whole dictionary goes to this browser's storage. Saves run
 * one after another, each based on the previous one's revision. (Saving to the user's
 * computer is the Save button: a download.)
 */
function save() {
  saving = saving.then(async () => {
    const lex = state.lex;
    if (!lex || !lex.dirty || !state.langId) return;
    setStatus("Keeping…");
    const body = lex.serialize();
    lex.markSaved(); // changes made meanwhile mark it dirty again
    try {
      state.rev = await storage.save(state.langId, body, state.rev);
      const name = lex.getProperty("name");
      if (typeof name === "string" && name) state.name = name;
      $("#file-name").textContent = state.name;
      refreshUndo();
      updateSaveButton();
      if (!lex.dirty) setStatus("Kept in this browser", "ok");
    } catch (e) {
      lex.dirty = true;
      if (e instanceof ConflictError) {
        setStatus("Not kept", "error");
        showBanner(`${state.name} was changed in another tab or window since this page loaded it.`, [
          ["Load that version (discard my changes)", load],
          ["Keep my version", () => { state.rev = e.rev; hideBanner(); save(); }],
        ]);
      } else {
        setStatus(`Not kept: ${errorText(e)}`, "error");
      }
    }
  });
  return saving;
}

/** The Save button shows a dot when there are changes not yet saved to the user's computer. */
function updateSaveButton() {
  const btn = $("#save-btn");
  btn.disabled = !state.lex;
  $("#menu-save").disabled = !state.lex;
  $("#menu-duplicate").disabled = !state.lex;
  const pending = Boolean(state.lex) && state.downloadedRev !== state.rev;
  btn.classList.toggle("pending", pending);
  btn.title = !state.lex ? "" : pending
    ? (state.downloadedRev === null ? "Never saved to your computer: download it as a .zip" : "Changed since you last saved it to your computer: download it as a .zip")
    : "Saved to your computer (download it again as a .zip)";
}

window.addEventListener("beforeunload", (ev) => {
  if (state.lex?.dirty || classes.isDirty() || posEditor.isDirty() || spellingEditor.isDirty() || formState() !== formSnapshot) ev.preventDefault();
});

function setStatus(text, kind = "") {
  const el = $("#save-status");
  el.textContent = text;
  el.className = `status ${kind}`;
}

function showBanner(text, actions = []) {
  const b = $("#banner");
  b.removeAttribute("style");
  fill(b, h("span", {}, text), ...actions.map(([label, fn]) => h("button", { onclick: fn }, label)));
  b.hidden = false;
}

function hideBanner() {
  $("#banner").hidden = true;
}

// ---- tabs ------------------------------------------------------------------

function showTab(tab) {
  if (tab === state.tab) return renderTab();
  if (state.tab === "pos" && posEditor.isDirty()) {
    if (!confirm("Discard the changes to this part of speech?")) return;
    posEditor.discard();
  }
  if (tab === "edit" && !syncEditor()) return;
  if (state.tab && state.tab !== "search") state.lastTab = state.tab;
  if (tab !== "search") $("#search").value = "";
  state.tab = tab;
  // Menu entries that jump to a part of a page (File › New…) are actions, not places: only their menu is highlighted.
  // The lexeme page has two modes, viewing ("words") and editing ("edit"), under one heading.
  for (const b of document.querySelectorAll("#tabs [data-tab]")) b.classList.toggle("active", (b.dataset.tab === tab || (b.dataset.tab === "words" && tab === "edit")) && !b.dataset.section);
  for (const m of document.querySelectorAll("#tabs .menu")) m.querySelector(".menu-head").classList.toggle("active", Boolean(m.querySelector(`[data-tab="${tab}"]`)));
  for (const sec of document.querySelectorAll("main > section")) sec.hidden = !sec.dataset.tabs.split(" ").includes(tab);
  $("#word-detail").hidden = tab !== "words";
  $("#word-editor").hidden = tab !== "edit";
  renderWordList();
  renderTab();
}

for (const b of document.querySelectorAll("#tabs [data-tab]")) b.addEventListener("click", () => { b.blur(); showTab(b.dataset.tab); });
$("#menu-save").addEventListener("click", (e) => { e.currentTarget.blur(); fileManager.saveZip(); });
$("#menu-duplicate").addEventListener("click", (e) => { e.currentTarget.blur(); fileManager.duplicate(); });
$("#save-btn").addEventListener("click", () => fileManager.saveZip());
$("#file-name").addEventListener("click", () => showTab("open"));
for (const b of document.querySelectorAll("#tabs .menu-head")) b.addEventListener("click", () => showTab(b.dataset.first));

function renderAll() {
  const lex = state.lex;
  $("#summary").textContent = lex
    ? `${plural(lex.wordCount, "lexeme")} · ${plural(lex.patternNames.length, "class", "classes")}`
    : "";
  fillPosLists();
  fillPatternSelect();
  fillFilterChoices();
  renderWordList();
  renderTab();
}

function renderTab() {
  // Pages that work without an open language.
  if (state.tab === "open") return fileManager.renderOpen($("#tab-open"));
  if (state.tab === "new") return fileManager.renderNew($("#tab-new"));
  if (state.tab === "import") return fileManager.renderImport($("#tab-import"));
  if (state.tab === "history" && state.langId) return renderHistory();
  if (!state.lex) {
    for (const id of ["#word-detail", "#collision-result", "#info-output", "#search-result", "#form-preview", "#spelling-result"]) fill($(id));
    $("#stats-output").textContent = "";
    return;
  }
  if (state.tab === "words") renderWordDetail();
  else if (state.tab === "edit") renderPreview();
  else if (state.tab === "classes") classes.render();
  else if (state.tab === "pos") posEditor.render();
  else if (state.tab === "search") renderSearch();
  else if (state.tab === "spelling") { spellingEditor.render($("#spelling-rules")); renderSpelling(); }
  else if (state.tab === "history") renderHistory();
  else if (state.tab === "collisions") renderCollisions();
  else if (state.tab === "stats") renderStats();
  else if (state.tab === "info") renderInfo();
  else if (state.tab === "alphabet") fileManager.renderAlphabet($("#tab-alphabet"));
}

function goToWord(id) {
  state.selectedId = id;
  showTab("words");
  renderWordList();
  const row = listRows.findIndex((w) => w.id === id);
  if (row >= 0 && listRows.length > VIRTUAL_FROM) { // a long list draws only the rows in view: scroll there first
    $("#word-list").scrollTop = Math.max(0, row - 3) * ROW_HEIGHT;
    drawVisibleRows();
  }
  document.querySelector("#word-list li.selected")?.scrollIntoView({ block: "nearest" });
}

const wordLink = (id, label) => h("a", { class: "word-link", onclick: () => goToWord(id) }, label);

// ---- paradigm table --------------------------------------------------------

/**
 * Every cell of a paradigm, as a grid (one feature down the rows, the rest across
 * the columns) or as a list, with a filter per feature.
 * @param pattern CompiledPattern
 * @param cells ParadigmCell[]
 * @param clashes Map<cell key, string[]>: forms in this cell that other words also have
 */
function paradigmView(pattern, cells, clashes = new Map(), opts = {}) {
  /** In the editor, clicking a form opens the cell editor (for the cell the form belongs to). */
  const clickable = (cell) => (opts.onCell ? { onclick: (e) => opts.onCell(cell, e.currentTarget), tabindex: 0, onkeydown: (e) => { if (e.key === "Enter") opts.onCell(cell, e.currentTarget); } } : {});
  let f = state.filters.get(pattern.name);
  if (!f) state.filters.set(pattern.name, (f = { values: new Map(), row: null }));
  const filters = f;
  const order = pattern.order;
  const box = h("div");

  const cellInfo = (c) => {
    const clash = clashes.get(c.canonical);
    const cls = [c.merged ? "merged" : c.status, clash ? "collides" : ""].join(" ");
    const text = c.forms.length ? c.forms.join(" / ") : "—";
    const notes = [labelSpec(c.key)];
    if (c.merged) notes.push(`duplicate form of ${labelSpec(c.canonical)}`);
    else if (c.status === "override") notes.push("non-standard form");
    else if (c.status === "missing") notes.push("no form");
    if (clash) notes.push(`identical to: ${clash.join("; ")}`);
    const spelling = c.forms.flatMap((f) => state.lex.orthography.check(f).map((p) => (c.forms.length > 1 ? `${f}: ${p.message}` : p.message)));
    notes.push(...spelling);
    return { clash, cls: spelling.length ? `${cls} misspelled` : cls, text, notes };
  };

  const listView = (shown) => {
    const rows = shown.map((c) => {
      const { clash, cls, text, notes } = cellInfo(c);
      const note = c.merged
        ? h("span", {}, `duplicate form of ${labelSpec(c.canonical)}`)
        : c.status === "override" ? h("span", { class: "tag warn" }, "non-standard form")
        : c.status === "missing" ? h("span", { class: "muted" }, "no form")
        : null;
      return h("tr", { class: cls },
        h("td", {}, labelSpec(c.key)),
        h("td", { class: opts.onCell ? "form editable" : "form", ...tip(c.forms, notes), ...clickable(c) }, text),
        h("td", {}, note, clash ? h("span", { class: "tag bad", "data-notes": clash.join("\n") }, "identical form") : null));
    });
    return h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Categories"), h("th", {}, "Form"), h("th", {}, ""))), h("tbody", {}, rows));
  };

  const tableView = (shown, rowFeat, features) => {
    // Features fixed by a filter don't need a column of their own.
    const colFeats = features.filter((x) => x !== rowFeat && !filters.values.get(x));
    const rowVals = rowFeat ? pattern.space.get(rowFeat).values.filter((v) => shown.some((c) => c.values[rowFeat] === v)) : [];
    if (shown.some((c) => rowFeat && c.values[rowFeat] === undefined)) rowVals.push(undefined);
    if (!rowFeat) rowVals.push(undefined);
    // Columns: each combination of the other features, in paradigm order.
    const cols = [];
    const seen = new Set();
    for (const c of shown) {
      const combo = colFeats.map((x) => c.values[x]);
      const k = combo.join("\u0000");
      if (!seen.has(k)) { seen.add(k); cols.push({ combo, k }); }
    }
    const grid = new Map(shown.map((c) => [`${rowFeat ? c.values[rowFeat] ?? "" : ""}\u0001${colFeats.map((x) => c.values[x]).join("\u0000")}`, c]));

    const head = colFeats.length
      ? colFeats.map((feat, level) => {
          const ths = [h("th", { class: "axis" }, labelName(feat))];
          for (let i = 0; i < cols.length;) {
            let j = i + 1;
            const prefix = (col) => col.combo.slice(0, level + 1).join("\u0000");
            while (j < cols.length && prefix(cols[j]) === prefix(cols[i])) j++;
            ths.push(h("th", { colSpan: j - i, class: j - i > 3 ? "colhead wide" : "colhead" }, labelName(cols[i].combo[level] ?? "")));
            i = j;
          }
          return h("tr", {}, ths);
        })
      : [h("tr", {}, h("th", { class: "axis" }, ""), h("th", { class: "colhead" }, "Form"))];
    // A merged form is one cell spanning every slot it fills, when those slots form a
    // rectangle in the grid. Only declared merges are joined, never accidental look-alikes.
    const matrix = rowVals.map((rv) => cols.map((col) => grid.get(`${rv ?? ""}\u0001${col.k}`) ?? null));
    const covered = matrix.map((row) => row.map(() => false));
    const same = (r, c, key) => !covered[r][c] && matrix[r][c]?.canonical === key;
    const body = matrix.map((row, r) => {
      const tds = [];
      row.forEach((cell, c) => {
        if (covered[r][c]) return;
        if (!cell) { tds.push(h("td", { class: "na", "data-notes": "no such form" })); return; }
        const key = cell.canonical;
        let w = 1;
        while (c + w < row.length && same(r, c + w, key)) w++;
        let ht = 1;
        while (r + ht < matrix.length && Array.from({ length: w }, (_, k) => c + k).every((k) => same(r + ht, k, key))) ht++;
        const members = [];
        for (let i = r; i < r + ht; i++) for (let k = c; k < c + w; k++) { covered[i][k] = true; members.push(matrix[i][k]); }
        const source = members.find((m) => !m.merged);   // the cell the others take their form from
        const span = { colSpan: w, rowSpan: ht };
        const { cls, text, notes } = cellInfo(source ?? cell);
        // Every cell the span covers, then the notes (non-standard, no form, identical to …).
        const joined = members.length > 1
          ? [...members.map((m) => labelSpec(m.key)), ...notes.slice(1)]
          : notes;
        tds.push(h("td", { ...span, class: `form ${cls}${members.length > 1 ? " span" : ""}${opts.onCell ? " editable" : ""}`, ...tip((source ?? cell).forms, joined), ...clickable(source ?? cell) }, text));
      });
      return h("tr", {}, h("th", { class: "rowhead" }, labelName(rowVals[r] ?? "—")), tds);
    });
    return h("table", { class: "grid" }, h("thead", {}, head), h("tbody", {}, body));
  };

  /** The features one table shows, and the one down its rows. */
  const layoutOf = (group) => {
    const features = order.filter((x) => group.cells.some((c) => c.values[x] !== undefined));
    // Default rows: the feature with the most values (the last one on a tie), which keeps tables tall rather than wide.
    const count = (x) => new Set(group.cells.map((c) => c.values[x]).filter((v) => v !== undefined)).size;
    const widest = features.reduce((best, x) => (count(x) >= count(best) ? x : best), features[0]);
    return { features, rowFeat: features.includes(filters.row) ? filters.row : widest };
  };
  // Kinds of form (finite verbs; participles; …) get a table each.
  const groups = groupCells(pattern.space, order, cells);

  const tables = (shown) => groups.map((group) => {
    const mine = group.cells.filter((c) => shown.includes(c));
    if (groups.length > 1 && !mine.length) return null;
    const { features, rowFeat } = layoutOf(group);
    const table = tableView(mine, rowFeat, features);
    return group.by
      ? h("div", { class: "form-group" }, h("h4", {}, `${labelName(group.by.feature)}: ${group.by.values.map(labelName).join(", ")}`), table)
      : table;
  });

  const draw = () => {
    // Ignore filters naming a feature or value this paradigm no longer has (after a grammar change).
    const active = [...filters.values].filter(([feat, v]) => v && order.includes(feat) && pattern.space.get(feat).values.includes(v));
    const shown = cells.filter((c) => active.every(([feat, v]) => c.values[feat] === v));
    const layout = state.layout;

    const toolbar = h("div", { class: "toolbar" });
    toolbar.append(h("div", { class: "segmented" },
      ["table", "list"].map((v) => h("button", {
        type: "button", class: layout === v ? "active" : "",
        onclick: () => { state.layout = v; localStorage.setItem("paradigmLayout", v); draw(); },
      }, v === "table" ? "Table" : "List"))));
    if (layout === "table" && order.length > 1) {
      const sel = h("select", { onchange: (ev) => { filters.row = ev.target.value; draw(); } },
        // With several tables, each chooses its own rows unless a feature is picked.
        groups.length > 1 ? h("option", { value: "" }, "automatic") : null,
        order.map((x) => h("option", { value: x }, labelName(x))));
      sel.value = groups.length > 1 ? (order.includes(filters.row) ? filters.row : "") : layoutOf(groups[0]).rowFeat;
      toolbar.append(h("label", {}, "Rows", sel));
    }
    if (order.length > 1) {
      for (const feat of order) {
        const sel = h("select", { onchange: (ev) => { filters.values.set(feat, ev.target.value); draw(); } },
          h("option", { value: "" }, "any"), pattern.space.get(feat).values.map((v) => h("option", { value: v }, labelName(v))));
        sel.value = active.some(([x]) => x === feat) ? filters.values.get(feat) : "";
        toolbar.append(h("label", {}, labelName(feat), sel));
      }
    }
    toolbar.append(
      h("span", { class: "muted" }, `${shown.length} of ${plural(cells.length, "form")}`));

    const legend = h("p", { class: "legend muted" },
      h("span", { class: "sw override" }, "non-standard form"),
      h("span", { class: "sw merged" }, "duplicate form"),
      h("span", { class: "sw collides" }, "identical form"),
      state.lex.orthography.hasAlphabet ? h("span", { class: "sw misspelled" }, "spelling problem") : null,
      h("span", {}, "— no form"));
    const hint = h("p", { class: "hint hover-hint" }, state.lex.orthography.hasAlphabet
      ? "Hover over a form for its pronunciation, grammatical categories and any problems."
      : "Hover over a form for its grammatical categories and any problems.");
    fill(box, toolbar,
      h("div", { class: "table-wrap" }, layout === "table" ? tables(shown) : listView(shown)),
      layout === "table" ? legend : null,
      hint);
  };
  draw();
  return box;
}

/** cell key -> labels of the other words that also have one of its forms. */
function clashesFromCollisions(collisions, isMine) {
  const out = new Map();
  for (const c of collisions) {
    const others = [...new Set(c.occurrences.filter((o) => !isMine(o)).map((o) => `${o.word} [${labelSpec(o.cell)}]`))];
    if (!others.length) continue;
    for (const o of c.occurrences.filter(isMine)) out.set(o.cell, [...(out.get(o.cell) ?? []), ...others]);
  }
  return out;
}

// ---- words tab -------------------------------------------------------------

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Sort a list of words by the chosen order; ties fall back to stem, then gloss. */
function sortWords(words, by) {
  const byStem = (a, b) => collator.compare(a.stem, b.stem) || collator.compare(a.gloss ?? "", b.gloss ?? "");
  if (by === "pos") return [...words].sort((a, b) => collator.compare(a.pos, b.pos) || byStem(a, b));
  if (by === "class") return [...words].sort((a, b) => collator.compare(a.pattern, b.pattern) || byStem(a, b));
  return [...words].sort(byStem);
}

/** Words passing the text box (stem, gloss) and the advanced filters. */
function filteredWords() {
  const lex = state.lex;
  const q = lex.key($("#word-search").value.trim());
  const pos = $("#filter-pos").value;
  const cls = $("#filter-class").value;
  const nonstandard = $("#filter-nonstandard").checked;
  const identical = $("#filter-identical").checked && lex.collidingWordIds();
  const misspelled = $("#filter-spelling").checked && spelled.ids; // (see renderWordList)
  const active = [pos, cls, nonstandard, identical, misspelled].filter(Boolean).length;
  $("#word-advanced summary").textContent = active ? `Advanced filters (${active})` : "Advanced filters";
  return lex.words.filter((w) =>
    (!q || [w.stem, w.gloss ?? ""].some((x) => lex.key(x).includes(q))) &&
    (!pos || w.pos === pos) &&
    (!cls || w.pattern === cls) &&
    (!nonstandard || Object.keys(w.def.overrides ?? {}).length > 0) &&
    (!identical || identical.has(w.id)) &&
    (!misspelled || misspelled.has(w.id)));
}

/** Lexemes with spelling problems, for the filter: as of one revision of one language. */
let spelled = { lex: null, revision: -1, ids: new Set() };
let spelling = { lex: null, revision: -1 }; // the check running for the list, if jobs has one
const upToDate = (x, lex) => x.lex === lex && x.revision === lex.revision;

/** Check every form's spelling a little at a time, showing progress in the list; then draw the list. */
function checkSpellingForFilter(lex, ul) {
  if (jobs.has(ul) && upToDate(spelling, lex)) return;
  const run = { lex, revision: lex.revision };
  spelling = run;
  runJob(ul, lex.spellingProblemsStepwise(), "Checking the spelling of every form", (found) => {
    spelled = { ...run, ids: new Set(found.map((p) => p.wordId)) };
    renderWordList();
  }, "li");
}

function renderWordList() {
  const ul = $("#word-list");
  const lex = state.lex;
  const waits = lex && ((lex.pendingForms && $("#filter-identical").checked) || ($("#filter-spelling").checked && !upToDate(spelled, lex)));
  if (!waits) jobs.delete(ul);
  if (!lex || waits) {
    listRows = []; // (so scrolling doesn't draw an old list over the message)
    ul.classList.remove("virtual");
  }
  if (!lex) return fill(ul);
  if (lex.pendingForms && $("#filter-identical").checked) {
    jobs.delete(ul);
    return fill(ul, h("li", { class: "empty" }, "Loading forms…"));
  }
  if (waits) return checkSpellingForFilter(lex, ul);
  const words = sortWords(filteredWords(), $("#word-sort").value);
  if (!words.length) {
    return fill(ul, h("li", { class: "empty" }, lex.wordCount ? "No matching lexemes" : "No lexemes yet. Use “New lexeme”."));
  }
  listRows = words;
  ul.classList.toggle("virtual", words.length > VIRTUAL_FROM);
  if (words.length > VIRTUAL_FROM) return drawVisibleRows();
  fill(ul, ...words.map(wordRow));
}

/** Lists longer than this draw only the rows in view (and a margin), as they scroll. */
const VIRTUAL_FROM = 300;
/** Height of one row of a long list (fixed by .list.virtual li in style.css). */
const ROW_HEIGHT = 34;
let listRows = [];

function wordRow(w) {
  const current = state.tab === "edit" ? state.editingId : state.selectedId;
  return h("li", {
    class: w.id === current ? "selected" : "",
    onclick: () => selectWord(w.id),
    "data-notes": w.def.note || undefined,
  }, h("span", { class: "name" }, h("strong", {}, w.stem), w.gloss ? h("span", { class: "muted" }, ` “${w.gloss}”`) : null),
     h("span", { class: "meta" }, `${w.pos} · ${w.pattern}`));
}

function drawVisibleRows() {
  const ul = $("#word-list");
  const margin = 15;
  const first = Math.max(0, Math.floor(ul.scrollTop / ROW_HEIGHT) - margin);
  const last = Math.min(listRows.length, Math.ceil((ul.scrollTop + (ul.clientHeight || 700)) / ROW_HEIGHT) + margin);
  const spacer = (rows) => h("li", { class: "spacer", style: `height: ${rows * ROW_HEIGHT}px`, "aria-hidden": "true" });
  fill(ul, spacer(first), ...listRows.slice(first, last).map(wordRow), spacer(listRows.length - last));
}

let rowsQueued = false;
$("#word-list").addEventListener("scroll", () => {
  if (listRows.length <= VIRTUAL_FROM || rowsQueued) return;
  rowsQueued = true;
  requestAnimationFrame(() => { rowsQueued = false; drawVisibleRows(); });
});

/** Choices for the advanced filters; the class list follows the chosen part of speech. */
function fillFilterChoices() {
  const lex = state.lex;
  if (!lex) return;
  const posSel = $("#filter-pos");
  const clsSel = $("#filter-class");
  const keepPos = posSel.value;
  const keepCls = clsSel.value;
  const poses = Object.keys(lex.settings().paradigms ?? {});
  fill(posSel, h("option", { value: "" }, "any"), poses.map((p) => h("option", { value: p }, p)));
  posSel.value = poses.includes(keepPos) ? keepPos : "";
  const classes = lex.patternNames.filter((n) => !posSel.value || lex.getPattern(n).pos === posSel.value);
  fill(clsSel, h("option", { value: "" }, "any"), classes.map((n) => h("option", { value: n }, n)));
  clsSel.value = classes.includes(keepCls) ? keepCls : "";
}

for (const id of ["#filter-pos", "#filter-class", "#filter-nonstandard", "#filter-identical", "#filter-spelling"]) {
  $(id).addEventListener("change", () => { if (id === "#filter-pos") fillFilterChoices(); renderWordList(); });
}
$("#filter-clear").addEventListener("click", () => {
  $("#filter-pos").value = "";
  $("#filter-class").value = "";
  for (const id of ["#filter-nonstandard", "#filter-identical", "#filter-spelling"]) $(id).checked = false;
  fillFilterChoices();
  renderWordList();
});
$("#word-sort").value = ["az", "pos", "class"].includes(localStorage.getItem("wordSort")) ? localStorage.getItem("wordSort") : "az";
$("#word-sort").addEventListener("change", () => { localStorage.setItem("wordSort", $("#word-sort").value); renderWordList(); });

$("#word-search").addEventListener("input", renderWordList);

/** Clicking a word in the list: show its forms, or (in the editor) load it for editing. */
function selectWord(id) {
  if (state.tab === "edit") {
    // Picking another lexeme while editing: leave the editor (if the changes may go) and show it.
    if (id === state.editingId || !confirmDiscardWord()) return;
    state.selectedId = id;
    resetForm();
    showTab("words");
  } else {
    state.selectedId = id;
    renderWordDetail();
  }
  renderWordList();
}

$("#word-new").addEventListener("click", () => {
  if (state.tab === "edit" && !confirmDiscardWord()) return;
  state.selectedId = null;
  resetForm();
  if (state.tab === "edit") { renderWordList(); renderPreview(); } else showTab("edit");
  form.elements.stem.focus();
});

function renderWordDetail() {
  const box = $("#word-detail");
  const lex = state.lex;
  const w = state.selectedId === null ? undefined : lex.getWord(state.selectedId);
  if (!w) return fill(box, h("p", { class: "muted" }, "Select a lexeme to see its forms."));
  const pattern = lex.getPattern(w.pattern);
  const cells = lex.paradigm(w.id);
  // Identical forms need every lexeme's forms: shown once they are worked out (see workOnForms).
  const waiting = lex.pendingForms > 0;
  const collisions = waiting ? [] : lex.collisionsOf(w.id);
  const clashes = clashesFromCollisions(collisions, (o) => o.wordId === w.id);

  const props = [["Part of speech", w.pos], ["Class", h("a", { class: "word-link", onclick: () => { showTab("classes"); classes.open(w.pattern); } }, w.pattern)]];
  const ov = Object.entries(w.def.overrides ?? {}), mg = formatMerges(w.def.merge), st = Object.entries(w.def.stems ?? {});
  if (ov.length) props.push(["Non-standard forms", ov.map(([spec, v]) => `${labelSpec(spec)} → ${v === null ? "no form" : [].concat(v).join(" / ")}`).join("\n")]);
  if (mg.length) props.push(["Special merges", specToRows(w.def.merge).map(describeRow).join("\n")]);
  for (const [f, v] of Object.entries(lex.intrinsicValues(w.id))) props.push([f, v]);
  if (w.def.note) props.push(["Note", w.def.note]);
  if (st.length) props.push(["Stems", st.map(([k, v]) => `${k}: ${v}`).join("\n")]);
  for (const [k, v] of Object.entries(w.def)) {
    if (!["stem", "pos", "pattern", "gloss", "overrides", "merge", "stems", "intrinsic", "note"].includes(k) && typeof v === "string") props.push([k, v]);
  }

  fill(box,
    h("div", { class: "word-head" },
      h("h2", {}, w.stem),
      lex.orthography.hasAlphabet ? h("span", { class: "ipa muted" }, lex.orthography.transcribe(w.stem).ipa) : null,
      w.gloss ? h("span", { class: "muted" }, `“${w.gloss}”`) : null,
      h("div", { class: "buttons" },
        h("button", { onclick: () => showTab("edit") }, "Edit"),
        h("button", { class: "danger", onclick: () => removeWord(w) }, "Remove"))),
    h("dl", { class: "props" }, props.map(([k, v]) => [h("dt", {}, k), h("dd", { style: "white-space: pre-wrap" }, v)])),
    waiting ? h("p", { class: "muted small" }, "Checking for forms identical to other lexemes’ forms…") : null,
    collisions.length
      ? h("div", { class: "msg warn" }, `${plural(collisions.length, "form")} of this lexeme ${collisions.length === 1 ? "is" : "are"} identical to another lexeme's form (marked “identical form”; hover for details).`)
      : null,
    spellingNote(cells),
    paradigmView(pattern, cells, clashes),
  );
}

/** A warning when some of these cells' forms break the spelling rules. */
function spellingNote(cells) {
  const bad = cells.filter((c) => !c.merged && c.forms.some((f) => state.lex.orthography.check(f).length)).length;
  if (!bad) return null;
  return h("div", { class: "msg warn" }, `${plural(bad, "form")} ${bad === 1 ? "breaks" : "break"} the spelling rules (wavy underline; hover for details).`);
}

function removeWord(w) {
  if (!confirm(`Remove ${w.label}?`)) return;
  state.lex.removeWord(w.id);
  if (state.editingId === w.id) resetForm();
  state.selectedId = null;
  save();
  renderAll();
}

// ---- add / edit tab --------------------------------------------------------

const form = $("#word-form");

function fillPosLists() {
  const lex = state.lex;
  const pos = new Set();
  if (lex) {
    const data = lex.settings();
    Object.keys(data.paradigms ?? {}).forEach((p) => pos.add(p));
    lex.patternNames.forEach((n) => { const p = lex.getPattern(n).pos; if (p) pos.add(p); });
    lex.words.forEach((w) => pos.add(w.pos));
  }
  const sorted = [...pos].sort();
  fill($("#pos-list"), ...sorted.map((p) => h("option", { value: p })));
  const statsPos = $("#stats-pos");
  const keep = statsPos.value;
  fill(statsPos, h("option", { value: "" }, "all"), ...sorted.map((p) => h("option", { value: p }, p)));
  statsPos.value = sorted.includes(keep) ? keep : "";
}

function fillPatternSelect() {
  const sel = form.elements.pattern;
  const keep = sel.value;
  const lex = state.lex;
  const names = lex ? lex.patternNames : [];
  fill(sel,
    h("option", { value: "" }, names.length ? "Choose…" : "No inflection classes yet"),
    names.map((n) => {
      const p = lex.getPattern(n);
      return h("option", { value: n }, `${n}  (${p.pos ?? "any part of speech"}, ${plural(p.cells.length, "form")})`);
    }));
  sel.value = names.includes(keep) ? keep : "";
}

form.elements.pattern.addEventListener("change", () => {
  const p = state.lex?.getPattern(form.elements.pattern.value);
  if (p?.pos) form.elements.pos.value = p.pos;
  updateStemHint();
  renderPreview();
});

/** The non-standard-forms hint, with an example spec from the chosen class's own features. */
/** Non-standard forms and stems being edited: { spec: forms | null } and { stem name: stem }. */
let overridesDraft = {};
let stemsDraft = {};

/** The list of non-standard forms in the editor. */
function renderOverrideList() {
  const box = $("#lexeme-overrides");
  const entries = Object.entries(overridesDraft);
  fill(box, entries.length
    ? h("ul", { class: "override-list" }, entries.map(([spec, value]) => h("li", {},
        h("span", { class: "muted" }, labelSpec(spec)), " → ",
        value === null ? h("em", { class: "muted" }, "no form") : h("strong", {}, [].concat(value).join(" / ")),
        h("button", { type: "button", class: "link-button", title: "Back to the regular form", onclick: () => { delete overridesDraft[spec]; renderOverrideList(); renderPreviewSoon(); } }, "×"))))
    : h("p", { class: "muted small" }, "None."));
}

/** One field per stem the class uses; empty means "derived by the class's rule". */
function renderStemFields() {
  const box = $("#lexeme-stems");
  const p = state.lex?.getPattern(form.elements.pattern.value);
  const names = p ? [...p.stemNames] : [];
  if (!names.length) return fill(box, h("p", { class: "muted small" }, p ? "This class uses only the stem itself." : "Choose an inflection class first."));
  const stem = form.elements.stem.value.trim();
  let derived = {};
  try { derived = stem ? p.deriveStems(stem) : {}; } catch { derived = {}; }
  fill(box, h("div", { class: "toolbar" }, names.map((n) => h("label", {}, n,
    h("input", {
      class: "short", value: stemsDraft[n] ?? "", placeholder: derived[n] ? `${derived[n]} (derived)` : "derived",
      oninput: (e) => { stemsDraft[n] = e.target.value; renderPreviewSoon(); },
    })))));
}

/** The small panel for one cell's form, opened by clicking it in the editor's forms table. */
const cellPanel = h("div", { id: "cell-panel", hidden: true });
document.body.append(cellPanel);
function closeCellEditor() { cellPanel.hidden = true; }
/** A spec as feature -> values; a bare form name (whole-form classes) as form -> [name]. */
function specMap(spec) {
  if (!spec.includes("=")) return new Map([["form", [spec]]]);
  return new Map(spec.split("|").map((p) => {
    const eq = p.indexOf("=");
    return [p.slice(0, eq).trim(), p.slice(eq + 1).split(",").map((v) => v.trim())];
  }));
}

/** The cell's values, from its key ("number=sg|case=acc"). */
const cellValues = (key) => Object.fromEntries([...specMap(key)].map(([f, v]) => [f, v[0]]));

/** The non-standard-form entry naming exactly this cell (features in any order), and broader ones covering it. */
function overridesFor(key) {
  const values = cellValues(key);
  const n = Object.keys(values).length;
  let exact;
  const broader = [];
  for (const spec of Object.keys(overridesDraft)) {
    const m = specMap(spec);
    const covers = [...m].every(([f, vs]) => vs.includes(values[f]));
    if (!covers) continue;
    if (m.size === n && [...m.values()].every((vs) => vs.length === 1)) exact = spec;
    else broader.push(spec);
  }
  return { exact, broader };
}

function openCellEditor(cell, anchor) {
  const found = overridesFor(cell.canonical);       // a merged form is edited where it comes from
  const key = found.exact ?? cell.canonical;
  const current = found.exact !== undefined ? overridesDraft[found.exact] : undefined;
  const input = h("input", {
    value: current === undefined || current === null ? "" : [].concat(current).join(", "),
    placeholder: cell.status === "regular" ? cell.forms.join(", ") : "",
  });
  const apply = (value) => {
    if (value === undefined) delete overridesDraft[key];
    else overridesDraft[key] = value;
    $("#irregular").open = true;
    closeCellEditor();
    renderOverrideList();
    renderPreview();
  };
  const setForm = () => {
    const forms = input.value.split(",").map((x) => x.trim()).filter(Boolean);
    if (!forms.length) return apply(undefined);
    apply(forms.length === 1 ? forms[0] : forms);
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); setForm(); } if (e.key === "Escape") closeCellEditor(); });
  fill(cellPanel,
    h("div", { class: "cell-panel-title" }, labelSpec(cell.canonical)),
    found.broader.length
      ? h("p", { class: "hint" }, `Also covered by ${found.broader.map((sp) => `“${labelSpec(sp)} → ${overridesDraft[sp] === null ? "no form" : [].concat(overridesDraft[sp]).join(" / ")}”`).join(", ")}; a form set here takes precedence for this cell.`)
      : null,
    h("label", {}, "Form (several: separate with commas)", input),
    h("div", { class: "buttons" },
      h("button", { type: "button", class: "primary", onclick: setForm }, "Set"),
      h("button", { type: "button", onclick: () => apply(null) }, "No form"),
      current !== undefined ? h("button", { type: "button", onclick: () => apply(undefined) }, "Regular") : null,
      h("button", { type: "button", onclick: closeCellEditor }, "Cancel")));
  cellPanel.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = cellPanel.getBoundingClientRect().width;
  cellPanel.style.left = `${Math.min(r.left, window.innerWidth - w - 12) + window.scrollX}px`;
  cellPanel.style.top = `${r.bottom + 6 + window.scrollY}px`;
  input.focus();
  input.select();
}
document.addEventListener("mousedown", (e) => { if (!cellPanel.hidden && !cellPanel.contains(e.target) && !e.target.closest?.("td.editable")) closeCellEditor(); });

/** Special merges and intrinsic values in the lexeme form; depend on the chosen class. */
let lexemeMergeRows = [];
let lexemeIntrinsic = {};
function renderLexemeExtras() {
  const lex = state.lex;
  const p = lex?.getPattern(form.elements.pattern.value);
  const pos = form.elements.pos.value.trim() || p?.pos;
  // Intrinsic features: the part of speech's, plus any the class doesn't inflect for.
  const box = $("#lexeme-intrinsic");
  for (const s of box.querySelectorAll("select")) if (s.value) lexemeIntrinsic[s.dataset.feature] = s.value; else delete lexemeIntrinsic[s.dataset.feature];
  const features = lex && pos ? lex.intrinsicFeaturesOf(pos, p) : [];
  fill(box, features.length ? h("div", { class: "toolbar intrinsic-fields" }, features.map((f) => {
    const dflt = p?.intrinsicDefaults?.[f];
    const sel = h("select", { "data-feature": f, onchange: () => renderPreviewSoon() },
      h("option", { value: "" }, dflt ? `${dflt} (class default)` : "—"), lex.space.get(f).values.map((v) => h("option", { value: v }, v)));
    sel.value = lexemeIntrinsic[f] ?? "";
    return h("label", {}, f, sel);
  })) : null);
  // Special merges, with the class's merges for reference.
  const features2 = p && p.kind === "slots" ? p.order.filter((f) => !p.uninflected.has(f)).map((f) => ({ name: f, values: p.space.get(f).values })) : [];
  const inherited = p ? [...p.merges].filter(([f]) => !p.uninflected.has(f)).flatMap(([f, table]) => [...table].flatMap(([from, rule]) => rule.options.map((o) =>
    describeRow({ feature: f, from, to: o.to, when: o.when ? [...o.when].map(([wf, vals]) => [wf, [...vals]]) : [] })))) : [];
  fill($("#lexeme-merges"), features2.length
    ? mergeEditor({ h, fill }, { features: features2, rows: lexemeMergeRows, inherited, inheritedTitle: `Its class (${p.name}) merges:`, allowOwnForm: true, onChange: () => renderPreviewSoon() })
    : h("p", { class: "muted small" }, "Choose an inflection class first."));
}
const renderPreviewSoon = () => { clearTimeout(previewTimer); previewTimer = setTimeout(renderPreview, 150); };

function updateStemHint() {
  renderLexemeExtras();
  renderOverrideList();
  renderStemFields();
}

let previewTimer;
form.addEventListener("input", (ev) => {
  if (ev.target.name === "force") return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreview, 150);
});

/** The word definition the form describes. Throws DictionaryError on bad syntax. */
function formDef() {
  const el = form.elements;
  // Keep any fields of the word that the form doesn't show (notes, tags, …).
  const original = state.editingId !== null ? state.lex.getWord(state.editingId)?.def ?? {} : {};
  const { stem: _s, pos: _p, pattern: _t, gloss: _g, overrides: _o, merge: _m, stems: _st, intrinsic: _i, note: _n, ...extra } = original;
  const def = { stem: el.stem.value.trim(), pos: el.pos.value.trim(), pattern: el.pattern.value, ...extra };
  if (el.gloss.value.trim()) def.gloss = el.gloss.value.trim();
  if (el.note.value.trim()) def.note = el.note.value.trim();
  const intrinsic = Object.fromEntries([...document.querySelectorAll("#lexeme-intrinsic select")].filter((s) => s.value).map((s) => [s.dataset.feature, s.value]));
  if (Object.keys(intrinsic).length) def.intrinsic = intrinsic;
  if (Object.keys(overridesDraft).length) def.overrides = { ...overridesDraft };
  const merge = rowsToSpec(lexemeMergeRows);
  if (merge) def.merge = merge;
  const usable = state.lex.getPattern(def.pattern)?.stemNames ?? new Set();
  const stems = Object.fromEntries(Object.entries(stemsDraft).filter(([k, v]) => usable.has(k) && v.trim()).map(([k, v]) => [k, v.trim()]));
  if (Object.keys(stems).length) def.stems = stems;
  return def;
}

/** Collisions of the form's word with words other than the one being edited. */
function formCollisions(def) {
  const editing = state.editingId;
  return state.lex.checkWord(def)
    .filter((c) => c.occurrences.some((o) => o.wordId !== -1 && o.wordId !== editing))
    .map((c) => ({ ...c, occurrences: c.occurrences.filter((o) => o.wordId !== editing) }));
}

function renderPreview() {
  const lex = state.lex;
  const problems = $("#form-problems");
  const preview = $("#form-preview");
  const forceRow = $("#force-row");
  forceRow.hidden = true;
  fill(problems);
  if (!lex) return;
  const el = form.elements;
  if (!el.stem.value.trim() || !el.pattern.value || !el.pos.value.trim()) {
    fill(preview, h("p", { class: "muted" }, "Fill in a stem, class and part of speech to see the forms."));
    return;
  }
  let def, cells, collisions;
  try {
    def = formDef();
    cells = lex.preview(def);
    collisions = formCollisions(def);
  } catch (e) {
    fill(problems, h("div", { class: "msg error" }, errorText(e)));
    fill(preview);
    return;
  }
  if (collisions.length) {
    const groups = groupCollisions(collisions);
    // When editing, forms already shared before this edit need no new confirmation.
    const before = new Map(state.editingId === null ? [] : lex.collisionsOf(state.editingId)
      .map((c) => [c.key, new Set(c.occurrences.map((o) => o.wordId))]));
    const added = collisions.filter((c) => c.occurrences.some((o) => o.wordId !== -1 && !before.get(c.key)?.has(o.wordId)));
    fill(problems, h("div", { class: "msg warn" },
      `${plural(collisions.length, "identical form")} with other lexemes${added.length < collisions.length ? ` (${added.length} new)` : ""}:\n`,
      groups.map((g) => `  ${g.words.join(" ↔ ")}: ${g.collisions.slice(0, 6).map((c) => c.occurrences[0].surface).join(", ")}${g.collisions.length > 6 ? ", …" : ""}\n`)));
    forceRow.hidden = added.length === 0;
  }
  const clashes = clashesFromCollisions(collisions, (o) => o.wordId === -1);
  fill(preview, spellingNote(cells), paradigmView(lex.getPattern(def.pattern), cells, clashes, { onCell: openCellEditor }));
}

form.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const lex = state.lex;
  if (!lex) return;
  const allowCollisions = form.elements.force.checked;
  try {
    const def = formDef();
    let id;
    if (state.editingId !== null) {
      lex.updateWord(state.editingId, def, { allowCollisions });
      id = state.editingId;
    } else {
      id = lex.addWord(def, { allowCollisions }).id;
    }
    // Back to the read-only view of the saved lexeme.
    state.selectedId = id;
    resetForm();
    closeCellEditor();
    save();
    renderAll();
    showTab("words");
  } catch (e) {
    const text = e instanceof CollisionError
      ? "Some of its forms are identical to other lexemes' forms. Tick the box below to save it anyway."
      : errorText(e);
    fill($("#form-problems"), h("div", { class: "msg error" }, text));
    if (e instanceof CollisionError) $("#force-row").hidden = false;
  }
});

// The editor is "dirty" when the form differs from the word (or empty form) it was loaded with.
let formSnapshot = "";
const formState = () => JSON.stringify([
  [...form.elements].filter((e) => e.name && e.name !== "force").map((e) => e.value),
  [...document.querySelectorAll("#lexeme-intrinsic select")].map((s) => s.value),
  rowsToSpec(lexemeMergeRows) ?? null,
  overridesDraft,
  stemsDraft,
]);
const confirmDiscardWord = () => formState() === formSnapshot || confirm("Discard your changes to this lexeme?");

/** Entering the editor: load the word selected in the list, or start a new one. */
function syncEditor() {
  if (state.selectedId === state.editingId) return true;
  if (!confirmDiscardWord()) return false;
  if (state.selectedId !== null && state.lex?.getWord(state.selectedId)) loadWordIntoForm(state.selectedId);
  else resetForm();
  return true;
}

function loadWordIntoForm(id) {
  const w = state.lex.getWord(id);
  if (!w) return resetForm();
  state.editingId = id;
  const el = form.elements;
  el.stem.value = w.stem;
  el.pattern.value = w.pattern;
  el.pos.value = w.pos;
  el.gloss.value = w.gloss ?? "";
  overridesDraft = { ...(w.def.overrides ?? {}) };
  stemsDraft = { ...(w.def.stems ?? {}) };
  el.note.value = w.def.note ?? "";
  lexemeMergeRows = specToRows(w.def.merge);
  lexemeIntrinsic = { ...(w.def.intrinsic ?? {}) };
  el.force.checked = false;
  $("#irregular").open = Boolean(Object.keys(overridesDraft).length || lexemeMergeRows.length || Object.keys(stemsDraft).length);
  renderLexemeExtras();
  $("#form-title").textContent = `Editing ${w.label}`;
  $("#form-submit").textContent = "Save changes";
  $("#form-delete").hidden = false;
  fill($("#form-problems"));
  $("#force-row").hidden = true;
  updateStemHint();
  formSnapshot = formState();
}

function resetForm() {
  state.editingId = null;
  form.reset();
  lexemeMergeRows = [];
  lexemeIntrinsic = {};
  overridesDraft = {};
  stemsDraft = {};
  $("#irregular").open = false;
  $("#form-title").textContent = "New lexeme";
  $("#form-submit").textContent = "Add lexeme";
  $("#form-delete").hidden = true;
  fill($("#form-problems"));
  $("#force-row").hidden = true;
  updateStemHint();
  formSnapshot = formState();
}

/** Cancel: drop the changes and go back to viewing the lexeme (or nothing, for a new one). */
$("#form-revert").addEventListener("click", () => {
  if (!confirmDiscardWord()) return;
  closeCellEditor();
  resetForm();
  showTab("words");
});
$("#form-delete").addEventListener("click", () => {
  const w = state.editingId !== null && state.lex.getWord(state.editingId);
  if (w) removeWord(w);
});

// ---- search ----------------------------------------------------------------

let searchTimer;
$("#search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if ($("#search").value.trim()) showTab("search");
    else if (state.tab === "search") showTab(state.lastTab || "words");
  }, 120);
});
$("#search").addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  ev.target.value = "";
  if (state.tab === "search") showTab(state.lastTab || "words");
});

/** From the search results to a lexeme, with the lexeme list's own search box emptied. */
function openFoundWord(id) {
  $("#word-search").value = "";
  goToWord(id);
}

const SEARCH_AREAS = [
  ["language", "Language"], ["letter", "Letters"], ["letterClass", "Letter classes"], ["rule", "Spelling rules"],
  ["pos", "Parts of speech"], ["feature", "Features"], ["class", "Inflection classes"],
];

/** Open the page where a search result is edited. */
function openFound({ area, name }) {
  if (area === "language") return showTab("info");
  if (area === "letter") { fileManager.selectLetter(name); return showTab("alphabet"); }
  if (area === "letterClass" || area === "rule") return showTab("spelling");
  if (area === "class") { showTab("classes"); return classes.open(name); }
  const paradigms = state.lex.settings().paradigms ?? {};
  const intrinsic = state.lex.intrinsicByPos;
  // A feature is edited under a part of speech that has it (if any does).
  const pos = area === "pos" ? name : Object.keys(paradigms).find((p) => paradigms[p].includes(name) || intrinsic[p]?.includes(name));
  showTab("pos");
  if (pos !== undefined) posEditor.open(pos, area === "feature" ? name : null);
}

/**
 * Lexemes containing the text (stem, gloss, note, …), forms that are or start with it,
 * and everything else that can be edited and contains it.
 */
function renderSearch() {
  const out = $("#search-result");
  const lex = state.lex;
  if (waitingForForms(out)) return;
  const q = $("#search").value.trim();
  if (!q) return fill(out);
  const k = lex.key(q);
  const words = lex.searchWords(q);
  const exact = lex.lookup(q);
  const LIMIT = 200;
  // Longer forms starting with it, from the index's sorted keys (no need to go through every lexeme).
  const more = lex.lookupPrefix(q, LIMIT + exact.length + 1).filter((o) => lex.key(o.surface) !== k).slice(0, LIMIT);
  const formRows = (occs) => occs.map((o) => h("tr", {},
    h("td", { class: "form", ...tip([o.surface]) }, o.surface),
    h("td", {}, h("a", { class: "word-link", onclick: () => openFoundWord(o.wordId) }, o.word)),
    h("td", {}, labelSpec(o.cell)),
    h("td", { class: "muted", style: "white-space: pre-wrap" }, o.alsoFills.map(labelSpec).join("\n"))));
  const hits = searchSettings(lex.settings(), lex.orthography, q);
  const others = SEARCH_AREAS.map(([area, title]) => {
    const found = hits.filter((x) => x.area === area);
    if (!found.length) return null;
    return [
      h("h3", {}, `${title} (${found.length})`),
      h("ul", { class: "list search-words" }, found.slice(0, LIMIT).map((x) => h("li", { onclick: () => openFound(x) },
        h("strong", {}, x.name),
        h("span", { class: "muted small" }, x.matches.slice(0, 3).join(" · "), x.matches.length > 3 ? " …" : ""))),
        found.length > LIMIT ? h("li", { class: "empty" }, `and ${found.length - LIMIT} more: type more to narrow it down`) : null),
    ];
  });
  const forms = exact.length + more.length;
  if (!words.length && !forms && !hits.length) return fill(out, h("p", { class: "muted" }, `Nothing found for “${q}”.`));
  fill(out,
    words.length ? [
      h("h3", {}, `Lexemes (${words.length})`),
      h("ul", { class: "list search-words" }, words.slice(0, LIMIT).map(({ word: w, match }) => h("li", { onclick: () => openFoundWord(w.id) },
        h("span", {}, h("strong", {}, w.stem), w.gloss ? h("span", { class: "muted" }, ` “${w.gloss}”`) : null,
          match ? h("span", { class: "muted small" }, ` — ${match}`) : null),
        h("span", { class: "meta" }, `${w.pos} · ${w.pattern}`))),
        words.length > LIMIT ? h("li", { class: "empty" }, `and ${words.length - LIMIT} more: type more to narrow it down`) : null),
    ] : null,
    forms ? [
      h("h3", {}, `Forms (${forms}${more.length >= LIMIT ? "+" : ""})`),
      h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Form"), h("th", {}, "Lexeme"), h("th", {}, "Categories"), h("th", {}, "Also fills (merged)"))),
        h("tbody", {}, formRows(exact), formRows(more))),
    ] : null,
    others);
}

// ---- collisions ------------------------------------------------------------

function renderCollisions() {
  const lex = state.lex;
  const out = $("#collision-result");
  if (waitingForForms(out)) return;
  const collisions = lex.findCollisions();
  if (!collisions.length) return fill(out, h("div", { class: "msg ok" }, `No collisions among ${plural(lex.words.length, "lexeme")}: no two lexemes share a form.`));
  const groups = groupCollisions(collisions);
  fill(out,
    h("p", {}, `${plural(collisions.length, "identical form")} across different lexemes, in ${plural(groups.length, "group")}. Duplicate forms within one lexeme are never counted; these are accidental look-alikes.`),
    groups.map((g) => {
      // A group's table is made when it is opened: a large language can have thousands of groups.
      const body = h("div");
      const box = h("details", { class: "group", ontoggle: () => {
        if (!box.open || body.firstChild) return;
        fill(body, h("table", {},
          h("thead", {}, h("tr", {}, h("th", {}, "Form"), h("th", {}, "Lexeme"), h("th", {}, "Categories"))),
          h("tbody", {}, g.collisions.flatMap((c) => c.occurrences.map((o, i) => h("tr", {},
            // One cell for the form, spanning every lexeme and cell that has it.
            i === 0 ? h("td", { class: "form shared", rowSpan: c.occurrences.length, ...tip([o.surface]) }, o.surface) : null,
            h("td", {}, wordLink(o.wordId, o.word)),
            h("td", {}, labelSpec(o.cell))))))));
      } },
        h("summary", {}, h("strong", {}, g.words.join(" ↔ ")), h("span", { class: "muted" }, ` — ${plural(g.collisions.length, "form")}`)),
        body);
      return box;
    }));
}

// ---- spelling ----------------------------------------------------------------

function renderSpelling() {
  const lex = state.lex;
  const out = $("#spelling-result");
  if (!lex.orthography.hasAlphabet) {
    $(".spelling-list-head").hidden = true;
    return fill(out);
  }
  $(".spelling-list-head").hidden = false;
  runJob(out, lex.spellingProblemsStepwise(), "Checking the spelling of every form", (found) => showSpellingProblems(out, found));
}

function showSpellingProblems(out, found) {
  const lex = state.lex;
  if (!found.length) return fill(out, h("div", { class: "msg ok" }, `Every form of ${plural(lex.words.length, "lexeme")} follows the spelling rules.`));
  const byMessage = new Map();
  for (const f of found) for (const p of f.problems) byMessage.set(p.message, [...(byMessage.get(p.message) ?? []), f]);
  const groups = [...byMessage].sort((a, b) => b[1].length - a[1].length);
  fill(out,
    h("p", {}, `${plural(found.length, "form")} of ${plural(new Set(found.map((f) => f.wordId)).size, "lexeme")} break the spelling rules.`),
    groups.map(([message, forms]) => h("details", { class: "group" },
      h("summary", {}, h("strong", {}, message), h("span", { class: "muted" }, ` — ${plural(forms.length, "form")} of ${[...new Set(forms.map((f) => f.word))].map((w) => w.split(" (")[0]).join(", ")}`)),
      h("div", {}, h("table", {},
        h("thead", {}, h("tr", {}, h("th", {}, "Form"), h("th", {}, "Lexeme"), h("th", {}, "Categories"))),
        h("tbody", {}, forms.map((f) => h("tr", {},
          h("td", { class: "form misspelled", ...tip([f.surface], f.problems.map((p) => p.message)) }, f.surface),
          h("td", {}, wordLink(f.wordId, f.word)),
          h("td", {}, labelSpec(f.cell))))))))));
}

// ---- history and undo ----------------------------------------------------------

/** Whether leaving now would lose drafts; asks first. */
function confirmLoseDrafts(action) {
  const drafts = [classes.isDirty() && "a class", posEditor.isDirty() && "a part of speech", spellingEditor.isDirty() && "the spelling rules", formState() !== formSnapshot && "a lexeme"].filter(Boolean);
  return !drafts.length || confirm(`${action} discards your unsaved changes to ${drafts.join(" and ")}. Continue?`);
}

/** Saved versions of the open language, newest first, with what each changed. `full` reads them all (History page). */
async function fetchHistory(full = false) {
  if (!state.langId) return { versions: [], undo: null };
  const raw = await storage.versions(state.langId);
  const parsed = readChain(raw, full ? raw.length : 2).map((v) => v.file);
  const versions = raw.map((v, i) => ({
    id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}),
    words: parsed[i]?.words?.length ?? null,
    classes: parsed[i]?.patterns ? Object.keys(parsed[i].patterns).length : null,
    changes: parsed[i] === undefined ? [] : !parsed[i] ? ["(unreadable)"] : i + 1 < raw.length ? describeChanges(parsed[i + 1] ?? { patterns: {}, words: [] }, parsed[i]) : ["first version"],
    current: i === 0,
  }));
  return { versions, undo: undoTarget(versions)?.id ?? null, chain: raw };
}

/** Enable Undo when there is a version to go back to, with what it would undo as a tooltip. */
async function refreshUndo() {
  const btn = $("#undo-btn");
  try {
    const data = await fetchHistory();
    state.history = data;
    btn.disabled = !data.undo;
    const head = data.versions[0];
    btn.title = data.undo && head ? `Undo: ${head.changes.join("; ")}` : "Nothing to undo";
  } catch {
    btn.disabled = true;
  }
}

async function restoreVersion(id, label) {
  if (!confirmLoseDrafts(label)) return;
  await saving; // let any pending save finish first
  const text = versionText(state.history?.chain ?? (await storage.versions(state.langId)), id);
  if (text === undefined) return setStatus("That version is gone", "error");
  try {
    Lexicon.fromJSON(text); // an old version must still load
    state.rev = await storage.save(state.langId, text, state.rev, { restoredFrom: id });
  } catch (e) {
    if (e instanceof ConflictError) return showBanner(`${state.name} was changed in another tab or window. Reload before restoring.`, [["Reload", load]]);
    return setStatus(`Not restored: ${errorText(e)}`, "error");
  }
  classes.reset();
  posEditor.reset();
  await load();
  setStatus(label === "Undo" ? "Undone" : "Restored", "ok");
  if (state.tab === "history") renderHistory();
}

$("#undo-btn").addEventListener("click", () => {
  const target = state.history?.undo;
  if (target) restoreVersion(target, "Undo");
});
$("#history-btn").addEventListener("click", () => showTab("history"));

const when = (iso) => {
  const d = new Date(iso);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  const rel = mins < 1 ? "just now" : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
  return `${d.toLocaleString()} (${rel})`;
};

async function renderHistory() {
  const out = $("#history-result");
  let data;
  try {
    data = await fetchHistory(true);
  } catch (e) {
    return fill(out, h("div", { class: "msg error" }, `Can't read the history: ${errorText(e)}`));
  }
  state.history = data;
  const byId = new Map(data.versions.map((v) => [v.id, v]));
  fill(out,
    h("div", { class: "word-head" },
      h("h2", {}, "History"),
      h("div", { class: "buttons" }, h("button", { disabled: !data.undo, onclick: () => restoreVersion(data.undo, "Undo") }, "Undo last change"))),
    h("p", { class: "muted" }, `Every change is kept as a version (the newest 300), in this browser with the language. Restoring a version keeps it as a new version, so it can be undone too. Include the history when you save the .zip to take it with you.`),
    data.versions.length
      ? h("table", { class: "history" },
          h("thead", {}, h("tr", {}, h("th", {}, "Saved"), h("th", {}, "Changes"), h("th", {}, "Lexemes"), h("th", {}, "Classes"), h("th", {}))),
          h("tbody", {}, data.versions.map((v) => h("tr", { class: v.current ? "current" : "" },
            h("td", {}, when(v.time), v.current ? h("span", { class: "tag" }, "current") : null),
            h("td", {},
              v.restoredFrom ? h("div", { class: "muted small" }, `restored the version from ${byId.has(v.restoredFrom) ? new Date(byId.get(v.restoredFrom).time).toLocaleString() : "an older save"}`) : null,
              h("ul", { class: "changes" }, v.changes.map((c) => h("li", {}, c)))),
            h("td", {}, v.words ?? "?"),
            h("td", {}, v.classes ?? "?"),
            h("td", {}, v.current ? null : h("button", { onclick: () => restoreVersion(v.id, "Restoring this version") }, "Restore"))))))
      : h("p", { class: "muted" }, "No saved versions yet."));
}

// ---- statistics ------------------------------------------------------------

for (const id of ["#stats-source", "#stats-pos", "#stats-top"]) $(id).addEventListener("change", renderStats);

function renderStats() {
  const out = $("#stats-output");
  jobs.delete(out);
  if (waitingForForms(out)) return;
  const top = Number($("#stats-top").value);
  const job = statisticsStepwise(state.lex, {
    source: $("#stats-source").value,
    pos: $("#stats-pos").value || undefined,
    top: Number.isInteger(top) && top > 0 ? top : undefined,
  });
  runJob(out, job, "Working out the statistics", (s) => { out.textContent = formatStatistics(s, { labels: true }); });
}

// ---- language info ---------------------------------------------------------

function renderInfo() {
  const lex = state.lex;
  const data = lex.settings();
  const spec = (s) => (typeof s === "string" ? s : Object.entries(s).map(([f, v]) => `${f}=${[].concat(v).join(",")}`).join("|"));
  const parts = [];
  const features = Object.entries(data.features ?? {});
  if (features.length) {
    parts.push(h("h3", {}, "Features"), h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Feature"), h("th", {}, "Values"), h("th", {}, "Only when"))),
      h("tbody", {}, features.map(([name, f]) => h("tr", {},
        h("td", { class: "mono" }, name), h("td", {}, f.values.join(" · ")),
        h("td", { class: "muted" }, f.applies_when ? labelSpec(spec(f.applies_when)) : ""))))));
  }
  const paradigms = Object.entries(data.paradigms ?? {});
  if (paradigms.length) {
    parts.push(h("h3", {}, "Paradigms"), h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Part of speech"), h("th", {}, "Features, in order"))),
      h("tbody", {}, paradigms.map(([pos, order]) => h("tr", {}, h("td", {}, pos), h("td", { class: "mono" }, order.join(" › ")))))));
  }
  const merges = formatMerges(data.merge);
  if (merges.length) parts.push(h("h3", {}, "Language-wide merges"), h("p", { class: "mono" }, merges.join("   ")));
  parts.push(h("h3", {}, "Inflection classes"), lex.patternNames.length ? h("table", {},
    h("thead", {}, h("tr", {}, ["Inflection class", "Part of speech", "Based on", "Forms", "Lexemes", "Description"].map((t) => h("th", {}, t)))),
    h("tbody", {}, lex.patternNames.map((n) => {
      const p = lex.getPattern(n);
      const def = data.patterns[n];
      return h("tr", {},
        h("td", { class: "mono" }, n), h("td", {}, p.pos ?? "any"),
        h("td", { class: "mono" }, def.extends ?? ""), h("td", {}, p.cells.length),
        h("td", {}, lex.patternUsage(n).words),
        h("td", { class: "muted" }, def.description ?? ""));
    }))) : h("p", { class: "muted" }, "No inflection classes yet."));
  const details = h("div", { class: "details" });
  fileManager.renderDetails(details);
  fill($("#info-output"), h("h2", {}, "Overview"), details, ...parts);
}

// ---- classes ---------------------------------------------------------------

const classes = createClassEditor({
  state, h, fill, plural, errorText, paradigmView, save, renderAll, goToWord, CollisionError, groupCollisions,
});

const fileManager = createFileManager({
  state, h, fill, plural, errorText, Lexicon, parseAlphabet, packLanguage, unpackLanguage, slug, save, renderAll, setStatus,
  go: (tab) => showTab(tab),
  openLanguage: (id, message, checked) => openLanguage(id, message, checked),
  flush: () => saving,
  afterDownload: () => { state.downloadedRev = state.rev; updateSaveButton(); setStatus("Saved to your computer", "ok"); if (state.tab === "open") fileManager.renderOpen($("#tab-open")); },
});

const spellingEditor = createSpellingEditor({ state, h, fill, plural, errorText, save, renderAll, Orthography, BUILT_IN_CLASSES });

/** Switch to another language kept in this browser (null: none), after any pending save, if no drafts would be lost. */
async function openLanguage(id, message, checked) {
  if (id !== state.langId && !confirmLoseDrafts("Opening another language")) return;
  await saving;
  state.langId = id;
  state.selectedId = null;
  const url = new URL(location.href);
  if (id) {
    localStorage.setItem("lastLanguage", id);
    url.searchParams.set("lang", id);
  } else {
    localStorage.removeItem("lastLanguage");
    url.searchParams.delete("lang");
  }
  history.replaceState(null, "", url);
  await load(checked);
  if (state.lex) showTab(state.lex.wordCount ? "words" : "pos");
  if (message) setStatus(message, "ok");
}

const posEditor = createPosEditor({
  state, h, fill, plural, errorText, paradigmView, save, grammar, Lexicon, CollisionError, groupCollisions,
  openClass: (name) => { showTab("classes"); classes.open(name); },
  /** After features or parts of speech change: drafts and filters elsewhere may name things that are gone. */
  afterGrammarChange: () => {
    classes.reset();
    state.filters.clear();
    if (state.editingId !== null) loadWordIntoForm(state.editingId);
    renderAll();
  },
});

// ---- start -----------------------------------------------------------------

/** Which language to open: the address (?lang=), else the last one used here, else none (the File page). */
async function start() {
  const fromUrl = new URL(location.href).searchParams.get("lang");
  const last = localStorage.getItem("lastLanguage");
  const known = new Set((await storage.list()).map((l) => l.id));
  state.langId = [fromUrl, last].find((id) => id && known.has(id)) ?? null;
  showTab(state.langId ? "words" : "open");
  await load();
}

start().catch((e) => showBanner(`Can't open this browser's storage: ${errorText(e)}. (Private windows may not allow it.)`, [["Retry", start]]));

// ---- tooltip: pronunciation and notes on hover ----------------------------------

const tooltip = h("div", { id: "tooltip", hidden: true });
document.body.append(tooltip);

document.addEventListener("mouseover", (ev) => {
  const el = ev.target instanceof Element ? ev.target.closest("[data-ipa], [data-notes]") : null;
  if (!el) { tooltip.hidden = true; return; }
  const ipa = el.dataset.ipa ? JSON.parse(el.dataset.ipa) : [];
  fill(tooltip,
    ipa.map(([form, pron]) => h("div", { class: "tip-ipa" }, ipa.length > 1 ? h("span", { class: "tip-form" }, form) : null, pron)),
    el.dataset.notes ? h("div", { class: "tip-notes" }, el.dataset.notes) : null);
  tooltip.hidden = false;
  const r = el.getBoundingClientRect();
  const t = tooltip.getBoundingClientRect();
  const left = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), window.innerWidth - t.width - 8);
  const below = r.bottom + 6 + t.height < window.innerHeight;
  tooltip.style.left = `${left + window.scrollX}px`;
  tooltip.style.top = `${(below ? r.bottom + 6 : r.top - t.height - 6) + window.scrollY}px`;
});
document.addEventListener("scroll", () => { tooltip.hidden = true; }, true);
