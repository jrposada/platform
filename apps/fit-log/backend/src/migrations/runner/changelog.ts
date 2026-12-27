import type { mongo } from 'mongoose';

import type { MigrationType } from './migration.ts';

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
  /** Absent until `up` finished, like `durationMs`. */
  appliedAt?: Date;
  durationMs?: number;
  /** What `up` returned, if anything. */
  state?: unknown;
};

export function changelog(db: mongo.Db): mongo.Collection<ChangelogEntry> {
  return db.collection<ChangelogEntry>('_migrations');
}
