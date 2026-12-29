import type { mongo } from 'mongoose';

import type {
  DataMigration,
  MigrationLog,
  MigrationType,
  SchemaMigration,
} from '../migration.ts';
import type { ChangelogEntry } from './changelog.ts';
import { changelog, sortLastFirst } from './changelog.ts';
import type { LoadedMigration } from './discovery.ts';
import type { LockTimings, MigrationLock } from './lock.ts';
import { acquireLock } from './lock.ts';
import { isRevertRefusedError } from './revert-refused.ts';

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
  /**
   * Reverts the last batch, newest first. An incomplete migration of an older
   * batch goes first, on its own.
   */
  rollback(options: { yes: boolean }): Promise<RevertResult>;
  /** Every migration, on disk or in the changelog, sorted by id. */
  status(): Promise<MigrationStatus[]>;
};

export type RunnerLog = {
  info(message: string): void;
  warn(message: string): void;
};

type Placement = Pick<ChangelogEntry, 'batch' | 'position'>;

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
        log.warn(`The lock was not released: ${error.message}`);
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
    const changed: string[] = [];
    for (const entry of applied) {
      const { _id: id, status } = entry;
      const type = onDisk.get(id)?.migration.type;
      if (status !== 'applied' && type === 'data') {
        throw new Error(
          `Migration ${id} is incomplete (${status}): it must stay a schema migration until it is finished or reverted.`
        );
      }
      if (!isChanged(entry)) continue;
      if (status === 'applied') {
        changed.push(id);
      } else {
        // Allowed, or a failing migration could never be fixed.
        log.warn(`${id} changed since it was left ${status}.`);
      }
    }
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
    placement: Placement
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
          ...placement,
          appliedAt: new Date(),
          durationMs: Date.now() - startedAt,
          ...(state !== undefined && { state }),
        },
        { session }
      );
    });
  }

  async function applySchema(
    lock: MigrationLock,
    { id, checksum }: LoadedMigration,
    migration: SchemaMigration,
    placement: Placement
  ): Promise<void> {
    await lock.transaction((session) =>
      entries.replaceOne(
        { _id: id },
        { type: 'schema', status: 'applying', checksum, ...placement },
        { session, upsert: true }
      )
    );
    const startedAt = Date.now();
    const state = await lock.keepAlive(() =>
      migration.up({ db, log: logFor(id) })
    );
    const applied = {
      status: 'applied' as const,
      appliedAt: new Date(),
      durationMs: Date.now() - startedAt,
      ...(state !== undefined && { state }),
    };
    await lock.transaction((session) =>
      entries.updateOne({ _id: id }, { $set: applied }, { session })
    );
  }

  async function apply(
    lock: MigrationLock,
    loaded: LoadedMigration,
    placement: Placement
  ): Promise<void> {
    log.info(`Applying ${loaded.id} (${loaded.migration.type})`);
    try {
      if (loaded.migration.type === 'data') {
        await applyData(lock, loaded, loaded.migration, placement);
      } else {
        await applySchema(lock, loaded, loaded.migration, placement);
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

  async function revertSchema(
    lock: MigrationLock,
    { _id: id, state, status: previousStatus }: ChangelogEntry,
    migration: SchemaMigration
  ): Promise<void> {
    const setStatus = (status: ChangelogEntry['status']) =>
      lock.transaction((session) =>
        entries.updateOne({ _id: id }, { $set: { status } }, { session })
      );

    await setStatus('reverting');
    try {
      await lock.keepAlive(() =>
        migration.down({ db, state, log: logFor(id) })
      );
    } catch (error) {
      // It changed nothing, so it must not block later `up` runs.
      if (isRevertRefusedError(error)) await setStatus(previousStatus);
      throw error;
    }
    await lock.transaction((session) =>
      entries.deleteOne({ _id: id }, { session })
    );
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
      } else {
        await revertSchema(lock, entry, migration);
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
      revert((lastFirst) => {
        const last = lastFirst[0];
        // Only an incomplete migration comes before a higher batch. The rest
        // of its batch may be what that higher batch builds on.
        return lastFirst.some(({ batch }) => last && batch > last.batch)
          ? lastFirst.slice(0, 1)
          : lastFirst.filter(({ batch }) => batch === last?.batch);
      }, options),

    up: () =>
      withLock(async (lock) => {
        const recorded = await readChangelog();
        const reverting = recorded.find(({ status }) => status === 'reverting');
        if (reverting) {
          throw new Error(
            `Migration ${reverting._id} is partly reverted: finish it with down or rollback first.`
          );
        }

        for (const { _id: id, status } of recorded) {
          if (!onDisk.has(id)) {
            log.warn(`${id} is ${status} but not on disk: skipping it.`);
          }
        }

        const statusOf = new Map(
          recorded.map(({ _id, status }) => [_id, status])
        );
        const sorted = migrations.toSorted((a, b) => (a.id < b.id ? -1 : 1));
        const queue = [
          ...sorted.filter(({ id }) => statusOf.get(id) === 'applying'),
          ...sorted.filter(({ id }) => !statusOf.has(id)),
        ];
        if (queue.length === 0) {
          log.info('Nothing to migrate.');
          return [];
        }

        const lastId = recorded.at(-1)?._id ?? '';
        const batch = Math.max(0, ...recorded.map((entry) => entry.batch)) + 1;
        for (const [index, loaded] of queue.entries()) {
          if (!statusOf.has(loaded.id) && loaded.id < lastId) {
            log.warn(`${loaded.id} is older than ${lastId}, already applied.`);
          }
          await apply(lock, loaded, { batch, position: index + 1 });
        }
        return queue.map(({ id }) => id);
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
