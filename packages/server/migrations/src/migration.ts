/**
 * `@jrposada/server-migrations/migration`: the only module a migration file
 * may import, apart from its own folder and the driver's types
 * (`import type { mongo } from 'mongoose'`): an applied migration must keep
 * working when the rest of the app changes.
 *
 * A frozen API: applied migrations depend on it, so changes must stay
 * backward compatible.
 */
import type { mongo } from 'mongoose';
import mongoose from 'mongoose';

export { isDeepStrictEqual } from 'node:util';

export const { ObjectId } = mongoose.mongo;
export type ObjectId = mongo.ObjectId;

export type MigrationType = 'data' | 'schema';

export type MigrationLog = (message: string) => void;

type BaseContext = { db: mongo.Db; log: MigrationLog };

/** Every operation must pass `session`: one that doesn't escapes the transaction. */
type DataContext = BaseContext & { session: mongo.ClientSession };

/** Adds, changes or removes documents without changing their shape. Runs in one transaction. */
export type DataMigration<S = unknown> = {
  type: 'data';
  /** May return a small serializable state, stored and given to `down`. */
  up(context: DataContext): Promise<S>;
  down(context: DataContext & { state: S }): Promise<void>;
};

/**
 * Adds an entity or changes its shape. Runs without a transaction, so `up` and
 * `down` must be safe to run again from any partial state.
 */
export type SchemaMigration<S = unknown> = {
  type: 'schema';
  /**
   * May return a small serializable state, stored and given to `down`. Only the
   * attempt that finished stores it, so it must not depend on what that attempt
   * found or changed, such as "I created the collection": an earlier attempt
   * that failed may have done it.
   */
  up(context: BaseContext): Promise<S>;
  /** `state` is undefined when `up` never finished. */
  down(context: BaseContext & { state: S | undefined }): Promise<void>;
};

export type Migration = DataMigration | SchemaMigration;

/**
 * Thrown by a `down` that refuses on purpose, such as an irreversible
 * migration. Throw it before writing anything: the runner then treats the
 * migration as if the revert had never started.
 */
export class RevertRefusedError extends Error {
  constructor(message?: string) {
    super(message);
    // The runner checks this brand, not the class: see runner/revert-refused.ts.
    Object.defineProperty(
      this,
      Symbol.for('@jrposada/server-migrations/RevertRefusedError'),
      { value: true }
    );
  }
}

export function defineMigration<S>(
  migration: DataMigration<S>
): DataMigration<S>;
export function defineMigration<S>(
  migration: SchemaMigration<S>
): SchemaMigration<S>;
export function defineMigration(migration: Migration): Migration {
  return migration;
}
