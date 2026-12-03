// Languages kept in the browser (IndexedDB), with their version history. Nothing is
// sent to a server: the page saves a language by downloading it (see files.js).
//
// languages: { id, name, text, rev, modified, words, classes, downloadedRev, downloadedAt }
// versions:  { key, langId, id, time, restoredFrom?, text }   (newest 300 per language)

const DB_NAME = "inflection-lexicon";
const KEEP = 300;

/** Raised when a save is based on an older revision (the language was changed in another tab). */
export class ConflictError extends Error {
  constructor(rev) {
    super("This language was changed in another tab or window.");
    this.name = "ConflictError";
    this.rev = rev;
  }
}

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore("languages", { keyPath: "id" });
      const v = d.createObjectStore("versions", { keyPath: "key" });
      v.createIndex("langId", "langId");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
const finished = (tx) => new Promise((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error ?? new Error("aborted")); });

/** Counts and name from dictionary text, for the list of languages. */
function summary(text) {
  try {
    const d = JSON.parse(text);
    return {
      words: Array.isArray(d.words) ? d.words.length : 0,
      classes: d.patterns ? Object.keys(d.patterns).length : 0,
      name: typeof d.name === "string" && d.name.trim() ? d.name.trim() : null,
    };
  } catch {
    return { words: 0, classes: 0, name: null };
  }
}

/** Version ids sort by time; the suffix keeps two saves in one millisecond apart. */
let lastStamp = 0;
function versionId() {
  const t = Math.max(Date.now(), lastStamp + 1);
  lastStamp = t;
  return { id: `${new Date(t).toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`, time: new Date(t).toISOString() };
}

async function versionsOf(store, langId) {
  const all = await done(store.index("langId").getAll(langId));
  return all.sort((a, b) => (a.id < b.id ? 1 : -1));
}

/** Add a version (unless it repeats the newest one), and drop the oldest beyond KEEP. */
async function addVersion(store, langId, text, restoredFrom) {
  const existing = await versionsOf(store, langId);
  if (existing[0]?.text === text && !restoredFrom) return;
  const { id, time } = versionId();
  store.put({ key: `${langId}|${id}`, langId, id, time, ...(restoredFrom ? { restoredFrom } : {}), text });
  for (const old of existing.slice(KEEP - 1)) store.delete(old.key);
}

/** Ask the browser not to clear our storage under pressure (it may say no). */
function persist() {
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
}

export const storage = {
  /** All languages, most recently changed first (without their text). */
  async list() {
    const d = await db();
    const all = await done(d.transaction("languages").objectStore("languages").getAll());
    return all
      .map(({ text: _t, ...rest }) => rest)
      .sort((a, b) => (a.modified < b.modified ? 1 : -1));
  },

  async get(id) {
    const d = await db();
    return done(d.transaction("languages").objectStore("languages").get(id));
  },

  /** A new language; `versions` (newest first) brings in an imported history. Returns its id. */
  async create(name, text, versions = []) {
    persist();
    const d = await db();
    const id = crypto.randomUUID();
    const tx = d.transaction(["languages", "versions"], "readwrite");
    const s = summary(text);
    const now = new Date().toISOString();
    tx.objectStore("languages").put({ id, name: s.name ?? name, text, rev: 1, modified: now, words: s.words, classes: s.classes, downloadedRev: null, downloadedAt: null });
    const vs = tx.objectStore("versions");
    for (const v of [...versions].reverse()) vs.put({ key: `${id}|${v.id}`, langId: id, id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}), text: v.text });
    // An imported history already ends with this content (perhaps formatted differently): no extra version.
    const same = (a, b) => { try { return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b)); } catch { return a === b; } };
    if (!versions[0] || !same(versions[0].text, text)) await addVersion(vs, id, text);
    await finished(tx);
    return id;
  },

  /**
   * Save new text for a language, based on revision `baseRev`; returns the new revision.
   * Throws ConflictError if it has changed since (another tab).
   */
  async save(id, text, baseRev, { restoredFrom } = {}) {
    const d = await db();
    const tx = d.transaction(["languages", "versions"], "readwrite");
    const langs = tx.objectStore("languages");
    const rec = await done(langs.get(id));
    if (!rec) throw new Error("This language is no longer in this browser.");
    if (rec.rev !== baseRev) {
      tx.abort();
      throw new ConflictError(rec.rev);
    }
    const s = summary(text);
    const rev = rec.rev + 1;
    langs.put({ ...rec, text, rev, modified: new Date().toISOString(), words: s.words, classes: s.classes, name: s.name ?? rec.name });
    await addVersion(tx.objectStore("versions"), id, text, restoredFrom);
    await finished(tx);
    return rev;
  },

  async remove(id) {
    const d = await db();
    const tx = d.transaction(["languages", "versions"], "readwrite");
    tx.objectStore("languages").delete(id);
    const vs = tx.objectStore("versions");
    for (const v of await versionsOf(vs, id)) vs.delete(v.key);
    await finished(tx);
  },

  /** Saved versions, newest first: { id, time, restoredFrom?, text }. */
  async versions(id) {
    const d = await db();
    return (await versionsOf(d.transaction("versions").objectStore("versions"), id)).map(({ key: _k, langId: _l, ...v }) => v);
  },

  /** Remember that revision `rev` was downloaded (saved to the user's computer). */
  async markDownloaded(id, rev) {
    const d = await db();
    const tx = d.transaction("languages", "readwrite");
    const store = tx.objectStore("languages");
    const rec = await done(store.get(id));
    if (rec) store.put({ ...rec, downloadedRev: rev, downloadedAt: new Date().toISOString() });
    await finished(tx);
  },
};
