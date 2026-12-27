import type { mongo } from 'mongoose';

import type { ChangelogEntry } from './changelog.ts';
import { changelog, sortLastFirst } from './changelog.ts';
import type { LoadedMigration } from './discovery.ts';
import type { LockTimings, MigrationLock } from './lock.ts';
import { acquireLock } from './lock.ts';
import type {
  DataMigration,
  MigrationLog,
  MigrationType,
} from './migration.ts';

export type MigrationStatus = {
  id: string;
  type: MigrationType;
  state: 'pending' | ChangelogEntry['status'];
  batch?: number;
  appliedAt?: Date;
  /** Its files changed since it was applied. */
  changed: boolean;
  /** In the changelog but not on disk. */
  unknown: boolean;
};

export type RevertResult = {
  /** False when there is something to revert and `yes` wasn't given. */
  confirmed: boolean;
  /** Reverted or, when not confirmed, what would be. */
  ids: string[];
};

export type Runner = {
  /** Applies all pending migrations as one batch. Returns their ids. */
  up(): Promise<string[]>;
  /** Reverts the last applied migration. */
  down(options: { yes: boolean }): Promise<RevertResult>;
  /** Reverts the last batch, newest first. */
  rollback(options: { yes: boolean }): Promise<RevertResult>;
  /** Every migration, on disk or in the changelog, sorted by id. */
  status(): Promise<MigrationStatus[]>;
};

export type RunnerLog = {
  info(message: string): void;
  warn(message: string): void;
};

export function createRunner({
  client,
  migrations,
  log,
  lockTimings,
}: {
  client: mongo.MongoClient;
  migrations: LoadedMigration[];
  log: RunnerLog;
  lockTimings?: LockTimings;
}): Runner {
  const db = client.db(undefined, { writeConcern: { w: 'majority' } });
  const entries = changelog(db);
  const onDisk = new Map(migrations.map((loaded) => [loaded.id, loaded]));

  function logFor(id: string): MigrationLog {
    return (message) => log.info(`${id}: ${message}`);
  }

  async function withLock<T>(
    run: (lock: MigrationLock) => Promise<T>
  ): Promise<T> {
    const lock = await acquireLock({ client, db, timings: lockTimings });
    try {
      return await run(lock);
    } finally {
      // Not worth hiding the run's own error: the lock expires by itself.
      await lock.release().catch((error: Error) => {
        log.warn(`Could not release the lock: ${error.message}`);
      });
    }
  }

  function isChanged(entry: ChangelogEntry): boolean {
    const loaded = onDisk.get(entry._id);
    return loaded !== undefined && loaded.checksum !== entry.checksum;
  }

  /** Reads the changelog and checks it against the files. */
  async function readChangelog(): Promise<ChangelogEntry[]> {
    const applied = await entries.find().sort({ _id: 1 }).toArray();
    const changed = applied.filter(isChanged).map(({ _id }) => _id);
    if (changed.length > 0) {
      throw new Error(
        `Applied migrations must not change, but these did: ${changed.join(', ')}. Restore their files and write a new migration instead.`
      );
    }
    return applied;
  }

  async function applyData(
    lock: MigrationLock,
    { id, checksum }: LoadedMigration,
    migration: DataMigration,
    batch: number
  ): Promise<void> {
    await lock.transaction(async (session) => {
      const startedAt = Date.now();
      const state = await migration.up({ db, session, log: logFor(id) });
      await entries.insertOne(
        {
          _id: id,
          type: 'data',
          status: 'applied',
          checksum,
          batch,
          appliedAt: new Date(),
          durationMs: Date.now() - startedAt,
          ...(state !== undefined && { state }),
        },
        { session }
      );
    });
  }

  async function apply(
    lock: MigrationLock,
    loaded: LoadedMigration,
    batch: number
  ): Promise<void> {
    log.info(`Applying ${loaded.id} (${loaded.migration.type})`);
    try {
      if (loaded.migration.type === 'data') {
        await applyData(lock, loaded, loaded.migration, batch);
      }
    } catch (error) {
      throw new Error(
        `Migration ${loaded.id} failed: ${(error as Error).message}`,
        { cause: error }
      );
    }
    log.info(`Applied ${loaded.id}`);
  }

  async function revertData(
    lock: MigrationLock,
    { _id: id, state }: ChangelogEntry,
    migration: DataMigration
  ): Promise<void> {
    await lock.transaction(async (session) => {
      await migration.down({ db, session, state, log: logFor(id) });
      await entries.deleteOne({ _id: id }, { session });
    });
  }

  async function revertOne(
    lock: MigrationLock,
    entry: ChangelogEntry,
    { id, migration }: LoadedMigration
  ): Promise<void> {
    log.info(`Reverting ${id} (${migration.type})`);
    try {
      if (migration.type === 'data') {
        await revertData(lock, entry, migration);
      }
    } catch (error) {
      throw new Error(
        `Reverting migration ${id} failed: ${(error as Error).message}`,
        { cause: error }
      );
    }
    log.info(`Reverted ${id}`);
  }

  async function revert(
    selectTargets: (lastFirst: ChangelogEntry[]) => ChangelogEntry[],
    { yes }: { yes: boolean }
  ): Promise<RevertResult> {
    async function readTargets() {
      const targets = selectTargets(sortLastFirst(await readChangelog()));
      return targets.map((entry) => {
        const loaded = onDisk.get(entry._id);
        if (!loaded) {
          throw new Error(
            `Can't revert ${entry._id}: it is not on disk. Use the newer image that applied it.`
          );
        }
        return { entry, loaded };
      });
    }

    if (!yes) {
      const ids = (await readTargets()).map(({ loaded }) => loaded.id);
      if (ids.length === 0) {
        log.info('Nothing to revert.');
        return { confirmed: true, ids };
      }
      log.info(`Would revert: ${ids.join(', ')}. Run again with --yes.`);
      return { confirmed: false, ids };
    }

    return withLock(async (lock) => {
      const targets = await readTargets();
      if (targets.length === 0) log.info('Nothing to revert.');
      for (const { entry, loaded } of targets) {
        await revertOne(lock, entry, loaded);
      }
      return { confirmed: true, ids: targets.map(({ loaded }) => loaded.id) };
    });
  }

  return {
    down: (options) => revert((lastFirst) => lastFirst.slice(0, 1), options),

    rollback: (options) =>
      revert(
        (lastFirst) =>
          lastFirst.filter(({ batch }) => batch === lastFirst[0]?.batch),
        options
      ),

    up: () =>
      withLock(async (lock) => {
        const applied = await readChangelog();
        const appliedIds = new Set(applied.map(({ _id }) => _id));

        for (const id of appliedIds) {
          if (!onDisk.has(id)) {
            log.warn(`${id} is applied but not on disk: skipping it.`);
          }
        }

        const pending = migrations.filter(({ id }) => !appliedIds.has(id));
        pending.sort((a, b) => (a.id < b.id ? -1 : 1));
        if (pending.length === 0) {
          log.info('Nothing to migrate.');
          return [];
        }

        const lastId = applied.at(-1)?._id ?? '';
        const batch = Math.max(0, ...applied.map((entry) => entry.batch)) + 1;
        for (const loaded of pending) {
          if (loaded.id < lastId) {
            log.warn(`${loaded.id} is older than ${lastId}, already applied.`);
          }
          await apply(lock, loaded, batch);
        }
        return pending.map(({ id }) => id);
      }),

    async status() {
      const applied = await entries.find().toArray();
      const appliedIds = new Set(applied.map(({ _id }) => _id));
      const statuses: MigrationStatus[] = [
        ...applied.map((entry) => ({
          id: entry._id,
          type: entry.type,
          state: entry.status,
          batch: entry.batch,
          appliedAt: entry.appliedAt,
          changed: isChanged(entry),
          unknown: !onDisk.has(entry._id),
        })),
        ...migrations
          .filter(({ id }) => !appliedIds.has(id))
          .map(({ id, migration }) => ({
            id,
            type: migration.type,
            state: 'pending' as const,
            changed: false,
            unknown: false,
          })),
      ];
      return statuses.sort((a, b) => (a.id < b.id ? -1 : 1));
    },
  };
}
