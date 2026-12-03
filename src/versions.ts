// Saved versions of a dictionary, wherever they are kept (files next to it for the
// CLI, the browser's storage for the web page). Browser-safe: no Node imports.

export interface VersionInfo {
  id: string;
  /** ISO time the version was recorded. */
  time: string;
  hash: string;
  size: number;
  /** Set when this version was made by restoring an older one. */
  restoredFrom?: string;
}

/**
 * The version "undo" goes back to: the one before the current version. When the
 * current version came from a restore, it stands for the version it restored, so
 * repeated undos keep going back instead of bouncing between two versions.
 */
export function undoTarget<V extends { id: string; restoredFrom?: string }>(versions: readonly V[]): V | undefined {
  const byId = new Map(versions.map((v) => [v.id, v]));
  let cur = versions[0];
  const seen = new Set<string>();
  while (cur?.restoredFrom && byId.has(cur.restoredFrom) && !seen.has(cur.id)) {
    seen.add(cur.id);
    cur = byId.get(cur.restoredFrom);
  }
  if (!cur) return undefined;
  return versions[versions.indexOf(cur) + 1];
}
