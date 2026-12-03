// Languages kept in the browser (IndexedDB), with their version history. Nothing is
// sent to a server: the page saves a language by downloading it (see files.js).
//
// languages: { id, name, text, rev, modified, words, classes, downloadedRev, downloadedAt }
// versions:  { key, langId, id, time, restoredFrom?, text | delta }   (newest 300 per language)
//
// Versions are a chain (see lib/versions.js): the newest, and every 50th, whole (text);
// the others as the delta from the next newer version. Read them with readChain and
// versionText. Records from before, all whole, are part of a valid chain as they are.

import { pushVersion } from "./lib/index.js";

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

/**
 * Each language's versions as last read or written by this page, so a save doesn't
 * read the whole history back. Cleared when the language is (re)loaded with get(),
 * and whenever a write fails.
 */
const cache = new Map();

async function versionsOf(store, langId) {
  if (cache.has(langId)) return cache.get(langId);
  const all = await done(store.index("langId").getAll(langId));
  const sorted = all.sort((a, b) => (a.id < b.id ? 1 : -1));
  cache.set(langId, sorted);
  return sorted;
}

const record = (langId, v) => ({ key: `${langId}|${v.id}`, langId, ...v });

/**
 * Add a version (unless it repeats the newest one): the newest before it becomes a
 * delta, and the oldest beyond KEEP are dropped. Returns the new list, for the cache.
 */
async function addVersion(store, langId, text, restoredFrom) {
  const existing = await versionsOf(store, langId);
  if (existing[0]?.text === text && !restoredFrom) return existing;
  const { id, time } = versionId();
  const plain = existing.map(({ key: _k, langId: _l, ...v }) => v);
  const next = pushVersion(plain, { id, time, ...(restoredFrom ? { restoredFrom } : {}), text }, KEEP).map((v) => record(langId, v));
  store.put(next[0]);
  if (next[1] && existing[0] && next[1].delta && !existing[0].delta) store.put(next[1]);
  const kept = new Set(next.map((v) => v.key));
  for (const old of existing) if (!kept.has(old.key)) store.delete(old.key);
  return next;
}

/** Run a write; the cache follows it only if it succeeds. */
async function writing(langId, fn) {
  try {
    const list = await fn();
    if (list) cache.set(langId, list);
    else cache.delete(langId);
  } catch (e) {
    cache.delete(langId);
    throw e;
  }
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
    cache.delete(id); // (re)loading: read the history afresh too (another tab may have changed it)
    const d = await db();
    return done(d.transaction("languages").objectStore("languages").get(id));
  },

  /**
   * A new language; `versions` brings in an imported history: a chain, newest first,
   * as unpackLanguage gives it. Returns its id.
   */
  async create(name, text, versions = []) {
    persist();
    const d = await db();
    const id = crypto.randomUUID();
    await writing(id, async () => {
      const tx = d.transaction(["languages", "versions"], "readwrite");
      const s = summary(text);
      const now = new Date().toISOString();
      tx.objectStore("languages").put({ id, name: s.name ?? name, text, rev: 1, modified: now, words: s.words, classes: s.classes, downloadedRev: null, downloadedAt: null });
      const vs = tx.objectStore("versions");
      const records = versions.map((v) => record(id, { id: v.id, time: v.time, ...(v.restoredFrom ? { restoredFrom: v.restoredFrom } : {}), ...(v.text !== undefined ? { text: v.text } : { delta: v.delta }) }));
      for (const r of records) vs.put(r);
      cache.set(id, records);
      // An imported history already ends with this content (perhaps formatted differently): no extra version.
      const same = (a, b) => { try { return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b)); } catch { return a === b; } };
      const list = versions[0]?.text !== undefined && same(versions[0].text, text) ? records : await addVersion(vs, id, text);
      await finished(tx);
      return list;
    });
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
      cache.delete(id); // another tab wrote to it: its history too
      tx.abort();
      throw new ConflictError(rec.rev);
    }
    const s = summary(text);
    const rev = rec.rev + 1;
    langs.put({ ...rec, text, rev, modified: new Date().toISOString(), words: s.words, classes: s.classes, name: s.name ?? rec.name });
    await writing(id, async () => {
      const list = await addVersion(tx.objectStore("versions"), id, text, restoredFrom);
      await finished(tx);
      return list;
    });
    return rev;
  },

  async remove(id) {
    const d = await db();
    const tx = d.transaction(["languages", "versions"], "readwrite");
    tx.objectStore("languages").delete(id);
    const vs = tx.objectStore("versions");
    for (const v of await versionsOf(vs, id)) vs.delete(v.key);
    cache.delete(id);
    await finished(tx);
  },

  /**
   * Saved versions, newest first, as a chain: { id, time, restoredFrom?, text | delta }.
   * Read them with readChain and versionText; don't change them.
   */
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
