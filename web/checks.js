// Checking a draft (a class or the grammar) against every lexeme in the background, a
// little at a time, so typing never waits for it. One check runs at a time: a check
// for a different draft replaces it (the old one is simply dropped).

/**
 * @param onProgress called after each slice of work with the check (to redraw its status)
 */
export function createCheckRunner(onProgress) {
  let current = null; // { key, check }
  let timer = 0;

  function tick() {
    const mine = current;
    if (!mine) return;
    const done = mine.check.step(12);
    onProgress(mine.check);
    if (!done && current === mine) timer = setTimeout(tick, 0);
  }

  return {
    /**
     * The check for this draft: the running (or finished) one if the key is the same,
     * else a new one from make(), started at once. `key` must change whenever the draft
     * or the language does.
     */
    run(key, make) {
      if (current?.key === key) return current.check;
      clearTimeout(timer);
      current = { key, check: make() };
      tick();
      return current.check;
    },
    /** The check for this key, if it is the current one. */
    get(key) {
      return current?.key === key ? current.check : null;
    },
    cancel() {
      clearTimeout(timer);
      current = null;
    },
  };
}

/** "Checking 1,200 of 4,000 lexemes…" */
export function progressText(check, plural) {
  const { done, total } = check.progress;
  if (!total) return "Getting the forms ready…";
  return `Checking ${done.toLocaleString()} of ${plural(total, "lexeme")}…`;
}
