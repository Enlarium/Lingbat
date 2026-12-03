// Long work done a little at a time, so a page stays responsive: call step() between
// other work (e.g. from setTimeout) until it returns true, show `progress` meanwhile,
// and drop the object to cancel. Browser-safe: no Node imports.

export interface Progress {
  /** Units of work done (lexemes, usually) and the total. */
  done: number;
  total: number;
}

export class Stepwise<T> {
  done = false;
  /** Why it stopped early: a mistake found, or the data changed underneath it. */
  error: Error | null = null;
  progress: Progress = { done: 0, total: 0 };
  private value: T | undefined;
  private readonly work: Generator<Progress, T>;
  private readonly stale: () => boolean;

  /**
   * @param work yields progress now and then, and returns the result
   * @param stale true once the data it works on has changed (it then stops with an error)
   */
  constructor(work: Generator<Progress, T>, stale: () => boolean = () => false) {
    this.work = work;
    this.stale = stale;
  }

  /** Work for about `ms` milliseconds; true when finished (or stopped by an error). */
  step(ms = 12): boolean {
    if (this.done) return true;
    const until = performance.now() + ms;
    try {
      do {
        if (this.stale()) throw new Error("the language changed while this was being worked out; it needs doing again");
        const r = this.work.next();
        if (r.done) {
          this.value = r.value;
          this.done = true;
          this.progress = { done: this.progress.total, total: this.progress.total };
          break;
        }
        this.progress = r.value;
      } while (performance.now() < until);
    } catch (e) {
      this.error = e instanceof Error ? e : new Error(String(e));
      this.done = true;
    }
    return this.done;
  }

  /** Do whatever is left at once; the result, or the error thrown. */
  finish(): T {
    while (!this.step(Infinity)) { /* keep going */ }
    if (this.error) throw this.error;
    return this.value as T;
  }

  /** The result, once done without an error. */
  get result(): T | undefined {
    return this.done && !this.error ? this.value : undefined;
  }
}

/** Run a generator to the end at once (the synchronous form of a stepwise job). */
export function runAll<T>(work: Generator<Progress, T>): T {
  for (;;) {
    const r = work.next();
    if (r.done) return r.value;
  }
}
