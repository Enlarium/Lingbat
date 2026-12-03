// Differences between two JSON values, small enough to keep one per saved version.
// Browser-safe: no Node imports.
//
// A delta turns `from` into `to`:
//   { "set": value }                                   replace the whole value
//   { "keys": { "k": delta, "gone": null } }           an object: change some keys (null: delete it)
//   { "items": [ [at, remove, [insert…]] | [at, delta] … ] }
//                                                      a list: splices and element edits, in order,
//                                                      each index counted after the steps before it
// Unchanged values are left out, so one edited lexeme in a large language is a few
// hundred bytes. Values shared between `from` and `to` (the same object) are skipped
// without being compared, which keeps diffs of large, mostly shared data fast.

export type Delta =
  | { set: unknown }
  | { keys: Record<string, Delta | null> }
  | { items: Array<[number, number, unknown[]] | [number, Delta]> };

const isObject = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** Deep equality of JSON values (object key order ignored). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (isObject(a)) {
    if (!isObject(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) if (!(k in b) || !jsonEqual(a[k], b[k])) return false;
    return true;
  }
  return false;
}

/** The delta from `from` to `to`, or null when they are equal. */
export function diff(from: unknown, to: unknown): Delta | null {
  if (from === to) return null;
  if (isObject(from) && isObject(to)) {
    const keys: Record<string, Delta | null> = {};
    let any = false;
    for (const k of Object.keys(from)) {
      if (!(k in to)) { keys[k] = null; any = true; }
    }
    for (const k of Object.keys(to)) {
      const d = k in from ? diff(from[k], to[k]) : { set: to[k] };
      if (d) { keys[k] = d; any = true; }
    }
    return any ? { keys } : null;
  }
  if (Array.isArray(from) && Array.isArray(to)) return diffList(from, to);
  return jsonEqual(from, to) ? null : { set: to };
}

function diffList(a: readonly unknown[], b: readonly unknown[]): Delta | null {
  // Common start and end first (cheap, and usually most of the list).
  let start = 0;
  while (start < a.length && start < b.length && jsonEqual(a[start], b[start])) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && jsonEqual(a[endA - 1], b[endB - 1])) { endA--; endB--; }
  if (start === endA && start === endB) return null;

  // The rest: the shortest edit script (Myers), then runs of removed and inserted
  // elements paired up as element edits where they line up.
  const ops = editScript(a.slice(start, endA), b.slice(start, endB));
  const items: Array<[number, number, unknown[]] | [number, Delta]> = [];
  let at = start; // position in the list as the steps so far have left it
  let ai = start;
  let bi = start;
  for (let i = 0; i < ops.length;) {
    if (ops[i] === "=") { at++; ai++; bi++; i++; continue; }
    const removed: unknown[] = [];
    const inserted: unknown[] = [];
    for (; i < ops.length && ops[i] !== "="; i++) {
      if (ops[i] === "-") removed.push(a[ai++]);
      else inserted.push(b[bi++]);
    }
    const paired = Math.min(removed.length, inserted.length);
    for (let k = 0; k < paired; k++) {
      const d = diff(removed[k], inserted[k]);
      if (d) items.push([at + k, d]);
    }
    if (removed.length > paired) items.push([at + paired, removed.length - paired, []]);
    if (inserted.length > paired) items.push([at + paired, 0, inserted.slice(paired)]);
    at += inserted.length;
  }
  return items.length ? { items } : null;
}

/** Most edits for which a fine-grained script is worked out; beyond it, one splice. */
const MAX_EDITS = 1000;

/** "=" keep, "-" remove from a, "+" insert from b: a shortest script turning a into b. */
function editScript(a: readonly unknown[], b: readonly unknown[]): string[] {
  const n = a.length;
  const m = b.length;
  const ka = a.map((x) => JSON.stringify(x));
  const kb = b.map((x) => JSON.stringify(x));
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && ka[x] === kb[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return [...Array<string>(n).fill("-"), ...Array<string>(m).fill("+")];
  // Walk back through the trace (trace[d] is the state before step d).
  const ops: string[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vv = trace[d]!;
    const k = x - y;
    const down = k === -d || (k !== d && vv[offset + k - 1]! < vv[offset + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const px = vv[offset + prevK]!;
    const py = px - prevK;
    while (x > px && y > py) { ops.push("="); x--; y--; }
    ops.push(down ? "+" : "-");
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) { ops.push("="); x--; y--; }
  return ops.reverse();
}

/**
 * Apply a delta. `value` is not changed: the result shares everything the delta
 * leaves alone with it, so a chain of versions costs little memory.
 */
export function applyDelta(value: unknown, delta: Delta): unknown {
  if ("set" in delta) return delta.set;
  if ("keys" in delta) {
    if (!isObject(value)) throw new Error("delta: expected an object");
    const out: Record<string, unknown> = { ...value };
    for (const [k, d] of Object.entries(delta.keys)) {
      if (d === null) delete out[k];
      else out[k] = k in value ? applyDelta(value[k], d) : applyDelta(undefined, d);
    }
    return out;
  }
  if (!Array.isArray(value)) throw new Error("delta: expected a list");
  const out = [...value];
  for (const step of delta.items) {
    if (step.length === 3) out.splice(step[0], step[1], ...step[2]);
    else {
      if (step[0] >= out.length) throw new Error("delta: list index out of range");
      out[step[0]] = applyDelta(out[step[0]], step[1]);
    }
  }
  return out;
}
