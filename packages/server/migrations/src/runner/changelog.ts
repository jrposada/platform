import type { mongo } from 'mongoose';

import type { MigrationType } from '../migration.ts';

/** One applied or incomplete migration. Reverting one deletes its entry. */
export type ChangelogEntry = {
  /** The migration's folder name. */
  _id: string;
  type: MigrationType;
  /** Only `schema` migrations can be incomplete: `applying` or `reverting`. */
  status: 'applying' | 'applied' | 'reverting';
  checksum: string;
  /** The `up` run that applied it. */
  batch: number;
  /** Its place, from 1, in the order its batch was applied in. */
  position: number;
  /** Absent until `up` finished, like `durationMs`. */
  appliedAt?: Date;
  durationMs?: number;
  /** What `up` returned, if anything. */
  state?: unknown;
};

export function changelog(db: mongo.Db): mongo.Collection<ChangelogEntry> {
  return db.collection<ChangelogEntry>('_migrations');
}

/**
 * Newest first, so the first one is the "last applied": incomplete ones, then
 * the reverse of the order they were applied in.
 */
export function sortLastFirst(entries: ChangelogEntry[]): ChangelogEntry[] {
  const incomplete = (entry: ChangelogEntry) =>
    Number(entry.status !== 'applied');
  return entries.toSorted(
    (a, b) =>
      incomplete(b) - incomplete(a) ||
      b.batch - a.batch ||
      b.position - a.position
  );
}
