// Deep copies of JSON-like data (definitions, files, paradigms), many times faster
// than structuredClone for the many small objects a language is made of.
// Browser-safe: no Node imports.

export function copy<T>(x: T): T {
  if (x === null || typeof x !== "object") return x;
  if (Array.isArray(x)) return x.map(copy) as T;
  const proto = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return structuredClone(x);
  const out: Record<string, unknown> = { ...(x as object) };
  for (const k in out) {
    const v = out[k];
    if (v !== null && typeof v === "object") out[k] = copy(v);
  }
  return out as T;
}
