// Merge editor, shared by inflection classes and lexemes. A merge: "for this feature,
// value X uses the form of value Y", everywhere or only in some contexts ("only
// when case is genitive"). Rows map to the file's merge spec:
//   { number: { du: "pl" } }                                   everywhere
//   { number: { du: { to: "pl", when: { case: ["gen"] } } } }  only in the genitive
//   { number: { du: [ {…}, {…} ] } }                           several contexts, first match wins
//   { number: { du: null } }                                   its own form (cancels an inherited merge)

import { labelName } from "./lib/index.js";

/** "case=gen,dat|number=pl" or { case: ["gen"] } -> [[feature, values]] */
function specPairs(spec) {
  if (!spec) return [];
  if (typeof spec === "string") {
    return spec.split("|").map((p) => p.trim()).filter(Boolean).map((p) => {
      const eq = p.indexOf("=");
      return [p.slice(0, eq).trim(), p.slice(eq + 1).split(",").map((v) => v.trim()).filter(Boolean)];
    });
  }
  return Object.entries(spec).map(([f, v]) => [f, Array.isArray(v) ? [...v] : [v]]);
}

/** Merge spec -> rows { feature, from, to (null: own form), when: [[feature, values]] }. */
export function specToRows(spec) {
  const rows = [];
  for (const [feature, table] of Object.entries(spec ?? {})) {
    for (const [from, target] of Object.entries(table)) {
      if (target === null) { rows.push({ feature, from, to: null, when: [] }); continue; }
      const list = typeof target === "string" ? [{ to: target }] : Array.isArray(target) ? target : [target];
      for (const c of list) rows.push({ feature, from, to: c.to, when: specPairs(c.when) });
    }
  }
  return rows;
}

/** Rows -> merge spec (undefined when empty). Rows for the same value keep their order. */
export function rowsToSpec(rows) {
  const out = {};
  for (const r of rows) {
    if (!r.feature || !r.from) continue;
    const table = (out[r.feature] ??= {});
    if (r.to === null) { table[r.from] = null; continue; }
    const when = r.when.filter(([f, vals]) => f && vals.length);
    const cond = when.length ? { to: r.to, when: Object.fromEntries(when.map(([f, v]) => [f, v.length === 1 ? v[0] : v])) } : { to: r.to };
    const prev = table[r.from];
    if (prev === undefined || prev === null) table[r.from] = when.length ? cond : r.to;
    else table[r.from] = [...(typeof prev === "string" ? [{ to: prev }] : Array.isArray(prev) ? prev : [prev]), cond];
  }
  return Object.keys(out).length ? out : undefined;
}

/** "number du uses the pl form, only when case is gen or voc" */
export function describeRow(r) {
  const to = r.to === null ? "its own form" : `the ${labelName(r.to)} form`;
  const when = r.when.filter(([f, v]) => f && v.length).map(([f, v]) => `${labelName(f)} is ${v.map(labelName).join(" or ")}`).join(" and ");
  return `${labelName(r.feature)} ${labelName(r.from)} uses ${to}${when ? `, only when ${when}` : ""}`;
}

/**
 * @param ui { h, fill }
 * @param opts {
 *   features: Array<{ name, values }>  the paradigm's inflected features,
 *   rows: row[] (edited in place),
 *   inherited: string[]                 merges from elsewhere, shown read-only,
 *   inheritedTitle: string,
 *   allowOwnForm: boolean               offer "its own form" (to cancel an inherited merge),
 *   onChange: () => void
 * }
 */
export function mergeEditor(ui, opts) {
  const { h, fill } = ui;
  const { features, rows, onChange } = opts;
  const box = h("div", { class: "merge-editor" });
  const byName = new Map(features.map((f) => [f.name, f]));

  const select = (options, value, onchange, cls) => {
    const s = h("select", { class: cls, onchange: (e) => onchange(e.target.value) }, options.map(([v, label]) => h("option", { value: v }, label)));
    s.value = value ?? "";
    return s;
  };

  function draw() {
    const list = rows.map((r, i) => {
      const feat = byName.get(r.feature);
      const values = feat?.values ?? [];
      const others = features.filter((f) => f.name !== r.feature);
      const whenLines = r.when.map((pair, j) => {
        const wf = byName.get(pair[0]);
        return h("div", { class: "merge-when" },
          h("span", { class: "muted" }, j === 0 ? "only when" : "and"),
          select(others.map((f) => [f.name, f.name]), pair[0], (v) => { r.when[j] = [v, []]; draw(); onChange(); }),
          h("span", { class: "muted" }, "is"),
          h("span", { class: "value-checks" }, (wf?.values ?? []).map((v) => h("label", { class: "inline check" },
            h("input", { type: "checkbox", checked: pair[1].includes(v), onchange: (e) => {
              pair[1] = e.target.checked ? [...pair[1], v] : pair[1].filter((x) => x !== v);
              onChange();
            } }), v))),
          h("button", { type: "button", title: "Remove this condition", onclick: () => { r.when.splice(j, 1); draw(); onChange(); } }, "×"));
      });
      return h("div", { class: "merge-row" },
        h("div", { class: "merge-main" },
          select(features.map((f) => [f.name, f.name]), r.feature, (v) => { r.feature = v; r.from = byName.get(v)?.values[0] ?? ""; r.to = byName.get(v)?.values[1] ?? null; r.when = []; draw(); onChange(); }),
          select(values.map((v) => [v, v]), r.from, (v) => { r.from = v; if (r.to === v) r.to = values.find((x) => x !== v) ?? null; draw(); onChange(); }),
          h("span", { class: "muted" }, "uses the form of"),
          select([...(opts.allowOwnForm ? [["", "its own form"]] : []), ...values.filter((v) => v !== r.from).map((v) => [v, v])], r.to ?? "",
            (v) => { r.to = v === "" ? null : v; if (r.to === null) r.when = []; draw(); onChange(); }),
          r.to !== null && !r.when.length && others.length
            ? h("button", { type: "button", class: "link-button", onclick: () => { r.when.push([others[0].name, []]); draw(); onChange(); } }, "only in some cases…")
            : null,
          h("button", { type: "button", class: "danger", title: "Remove this merge", onclick: () => { rows.splice(i, 1); draw(); onChange(); } }, "×")),
        whenLines,
        r.when.length && others.length > r.when.length
          ? h("button", { type: "button", class: "link-button and-also", onclick: () => { r.when.push([others.find((f) => !r.when.some(([w]) => w === f.name))?.name ?? others[0].name, []]); draw(); onChange(); } }, "and also when…")
          : null);
    });
    fill(box,
      opts.inherited?.length
        ? h("div", { class: "merge-inherited" }, h("span", { class: "muted small" }, opts.inheritedTitle ?? "Inherited:"),
            h("ul", {}, opts.inherited.map((t) => h("li", { class: "small" }, t))))
        : null,
      list.length ? list : h("p", { class: "muted small" }, "No merges."),
      features.length
        ? h("button", {
            type: "button",
            onclick: () => {
              const f = features[0];
              rows.push({ feature: f.name, from: f.values[1] ?? f.values[0], to: f.values[0] ?? null, when: [] });
              draw();
              onChange();
            },
          }, "Add a merge")
        : null);
  }
  draw();
  return box;
}
