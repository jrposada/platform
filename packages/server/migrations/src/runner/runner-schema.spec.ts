import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RevertRefusedError } from '../migration.ts';
import { dataMigration, schemaMigration } from '../testing/migrations.ts';
import type { TestDatabase } from '../testing/test-database.ts';
import { createTestDatabase } from '../testing/test-database.ts';
import { changelog } from './changelog.ts';
import type { LoadedMigration } from './discovery.ts';
import type { LockTimings } from './lock.ts';
import { createRunner } from './runner.ts';

const A = '20270101000000-a';
const B = '20270102000000-b';
const C = '20270103000000-c';

const RENEWS_FAST: LockTimings = { ttlMs: 500, renewEveryMs: 100 };

const log = { info: vi.fn(), warn: vi.fn() };

let database: TestDatabase;

beforeEach(async () => {
  vi.clearAllMocks();
  database = await createTestDatabase();
});

afterEach(async () => {
  await database.close();
});

function runnerWith(...migrations: LoadedMigration[]) {
  return createRunner({ client: database.client, migrations, log });
}

function entry(id: string) {
  return changelog(database.db).findOne({ _id: id });
}

/** Each recorded migration with its status. */
async function statuses() {
  const entries = await changelog(database.db).find().toArray();
  return Object.fromEntries(entries.map(({ _id, status }) => [_id, status]));
}

async function boom(): Promise<never> {
  throw new Error('boom');
}

async function refuse(): Promise<never> {
  throw new RevertRefusedError('on purpose');
}

/** Leaves `migration` in `applying`. */
async function failUp(id: string) {
  await runnerWith(schemaMigration(id, { up: boom }))
    .up()
    .catch(() => {});
  expect(await statuses()).toHaveProperty(id, 'applying');
}

/** Leaves `migration` in `reverting`. */
async function failDown(id: string) {
  const runner = runnerWith(schemaMigration(id, { down: boom }));
  await runner.up();
  await runner.down({ yes: true }).catch(() => {});
  expect(await statuses()).toHaveProperty(id, 'reverting');
}

async function loseLock() {
  await database.db
    .collection('_migrations_lock')
    .updateOne({}, { $set: { token: 'other' } });
}

/** Adds an entity: a collection with an index. */
const createWidgets = schemaMigration(A, {
  async up({ db }) {
    await db
      .collection('widgets')
      .createIndex({ sku: 1 }, { unique: true, name: 'sku' });
  },
  async down({ db }) {
    if ((await db.collection('widgets').countDocuments()) > 0) {
      throw new RevertRefusedError('widgets is not empty');
    }
    await db.dropCollection('widgets');
  },
});

async function widgetIndexes() {
  const exists = await database.db
    .listCollections({ name: 'widgets' })
    .hasNext();
  if (!exists) return undefined;
  const indexes = await database.db.collection('widgets').indexes();
  return indexes.map(({ name }) => name);
}

/** Changes an entity's shape: `title` becomes `name`. */
function renameField({ failAfterFirst = false } = {}) {
  return schemaMigration(A, {
    async up({ db }) {
      const books = db.collection('books');
      if (failAfterFirst) {
        await books.updateOne({}, { $rename: { title: 'name' } });
        await boom();
      }
      await books.updateMany({}, { $rename: { title: 'name' } });
    },
    async down({ db }) {
      await db
        .collection('books')
        .updateMany({}, { $rename: { name: 'title' } });
    },
  });
}

async function insertBooks() {
  await database.db
    .collection('books')
    .insertMany([{ title: '1' }, { title: '2' }, { title: '3' }]);
}

function books() {
  return database.db
    .collection('books')
    .find({}, { projection: { _id: 0 } })
    .toArray();
}

const TITLED = [{ title: '1' }, { title: '2' }, { title: '3' }];
const NAMED = [{ name: '1' }, { name: '2' }, { name: '3' }];

describe('up, down, up', () => {
  it('creates and drops a collection with indexes', async () => {
    const runner = runnerWith(createWidgets);

    await runner.up();
    expect(await widgetIndexes()).toEqual(['_id_', 'sku']);

    await runner.down({ yes: true });
    expect(await widgetIndexes()).toBeUndefined();
    expect(await statuses()).toEqual({});

    await runner.up();
    expect(await widgetIndexes()).toEqual(['_id_', 'sku']);
  });

  it('renames a field and back', async () => {
    await insertBooks();
    const runner = runnerWith(renameField());

    await runner.up();
    expect(await books()).toEqual(NAMED);

    await runner.down({ yes: true });
    expect(await books()).toEqual(TITLED);

    await runner.up();
    expect(await books()).toEqual(NAMED);
  });
});

describe('up', () => {
  it('gives the migration no session', async () => {
    const up = vi.fn(async () => {});
    await runnerWith(schemaMigration(A, { up })).up();

    expect(up).toHaveBeenCalledWith(
      expect.not.objectContaining({ session: expect.anything() })
    );
  });

  it('records the migration as applying, then as applied', async () => {
    let during: unknown;
    const migration = schemaMigration(A, {
      async up() {
        during = await entry(A);
        return { moved: 3 };
      },
    });
    await runnerWith(migration).up();

    const recorded = {
      _id: A,
      type: 'schema',
      checksum: 'c1',
      batch: 1,
      position: 1,
    };
    expect(during).toEqual({ ...recorded, status: 'applying' });
    expect(await entry(A)).toEqual({
      ...recorded,
      status: 'applied',
      appliedAt: expect.any(Date),
      durationMs: expect.any(Number),
      state: { moved: 3 },
    });
  });

  it('leaves a migration that failed halfway in applying', async () => {
    await insertBooks();

    await expect(
      runnerWith(renameField({ failAfterFirst: true })).up()
    ).rejects.toThrow(A);

    expect(await books()).toEqual([NAMED[0], TITLED[1], TITLED[2]]);
    expect(await statuses()).toEqual({ [A]: 'applying' });
  });

  it('runs an applying migration again', async () => {
    await insertBooks();
    await runnerWith(renameField({ failAfterFirst: true }))
      .up()
      .catch(() => {});

    await expect(runnerWith(renameField()).up()).resolves.toEqual([A]);

    expect(await books()).toEqual(NAMED);
    expect(await statuses()).toEqual({ [A]: 'applied' });
  });

  it('runs it before older pending ones, in the new batch', async () => {
    await runnerWith(dataMigration(A)).up();
    await failUp(C);

    await expect(
      runnerWith(dataMigration(A), dataMigration(B), schemaMigration(C)).up()
    ).resolves.toEqual([C, B]);

    expect(await entry(B)).toHaveProperty('batch', 3);
    expect(await entry(C)).toHaveProperty('batch', 3);
  });

  it('retries an edited file with a warning and its new checksum', async () => {
    await failUp(A);

    await runnerWith(schemaMigration(A, { checksum: 'c2' })).up();

    expect(await entry(A)).toMatchObject({ status: 'applied', checksum: 'c2' });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(A));
  });

  it('refuses while a migration is reverting', async () => {
    await failDown(A);

    await expect(
      runnerWith(schemaMigration(A), dataMigration(B)).up()
    ).rejects.toThrow(A);

    expect(await statuses()).toEqual({ [A]: 'reverting' });
  });

  it('refuses while one that is not on disk is reverting', async () => {
    await failDown(A);

    await expect(runnerWith(dataMigration(B)).up()).rejects.toThrow(A);
  });

  it('continues past an applying one that is not on disk', async () => {
    await failUp(A);

    await expect(runnerWith(dataMigration(B)).up()).resolves.toEqual([B]);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(A));
  });

  it('refuses an incomplete migration that became a data one', async () => {
    await failUp(A);

    await expect(runnerWith(dataMigration(A)).up()).rejects.toThrow(
      /must stay a schema migration/
    );
  });

  it('renews the lock during a long migration', async () => {
    const options = { client: database.client, log, lockTimings: RENEWS_FAST };
    const long = schemaMigration(A, { up: () => sleep(1200) });

    const run = createRunner({ ...options, migrations: [long] }).up();
    await sleep(900);

    await expect(runnerWith(long).up()).rejects.toThrow(/holds the lock/);
    await expect(run).resolves.toEqual([A]);
    expect(await statuses()).toEqual({ [A]: 'applied' });
  });

  it('warns that the lock stays when the migration is still running', async () => {
    const pending = Promise.withResolvers<void>();
    const migration = schemaMigration(A, {
      async up() {
        await loseLock();
        await pending.promise;
      },
    });
    const run = createRunner({
      client: database.client,
      migrations: [migration],
      log,
      lockTimings: RENEWS_FAST,
    }).up();

    await expect(run).rejects.toThrow(/lost the lock/);

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(/still pending/)
    );
    pending.resolve();
  });

  it('never records a migration after losing the lock', async () => {
    await expect(
      runnerWith(schemaMigration(A, { up: loseLock })).up()
    ).rejects.toThrow(/lost the lock/);

    expect(await statuses()).toEqual({ [A]: 'applying' });
  });
});

describe('down', () => {
  it('reverts an applying migration, without state', async () => {
    await failUp(A);
    const down = vi.fn(async () => {});

    await runnerWith(schemaMigration(A, { down })).down({ yes: true });

    expect(down).toHaveBeenCalledWith(
      expect.objectContaining({ state: undefined })
    );
    expect(await statuses()).toEqual({});
  });

  it('leaves a migration whose down failed in reverting', async () => {
    const runner = runnerWith(schemaMigration(A, { down: boom }));
    await runner.up();

    await expect(runner.down({ yes: true })).rejects.toThrow(A);

    expect(await statuses()).toEqual({ [A]: 'reverting' });
  });

  it.each(['c1', 'c2'])(
    'finishes a reverting migration (checksum %s)',
    async (checksum) => {
      await failDown(A);

      await runnerWith(schemaMigration(A, { checksum })).down({ yes: true });

      expect(await statuses()).toEqual({});
    }
  );
});

describe('rollback', () => {
  it("reverts the incomplete migration's batch", async () => {
    await runnerWith(dataMigration(A), schemaMigration(B, { up: boom }))
      .up()
      .catch(() => {});

    await expect(
      runnerWith(dataMigration(A), schemaMigration(B)).rollback({ yes: true })
    ).resolves.toEqual({ confirmed: true, ids: [B, A] });
  });

  it.each(['c1', 'c2'])(
    'finishes a reverting migration and its batch (checksum %s)',
    async (checksum) => {
      const failing = runnerWith(
        dataMigration(A),
        schemaMigration(B, { down: boom })
      );
      await failing.up();
      await failing.rollback({ yes: true }).catch(() => {});
      expect(await statuses()).toEqual({ [A]: 'applied', [B]: 'reverting' });

      await runnerWith(
        dataMigration(A),
        schemaMigration(B, { checksum })
      ).rollback({ yes: true });

      expect(await statuses()).toEqual({});
    }
  );
});

describe.each(['applying', 'reverting'])(
  'an incomplete migration (%s) older than the last batch',
  (status) => {
    const all = [dataMigration(A), schemaMigration(B), dataMigration(C)];

    async function recorded() {
      const entries = await changelog(database.db)
        .find()
        .sort({ _id: 1 })
        .toArray();
      return entries.map(({ _id, status, batch }) => [_id, status, batch]);
    }

    // An older image, without B, applied C after B failed.
    beforeEach(async () => {
      await runnerWith(dataMigration(A), schemaMigration(B, { up: boom }))
        .up()
        .catch(() => {});
      await runnerWith(dataMigration(A), dataMigration(C)).up();
      if (status === 'reverting') {
        await runnerWith(
          dataMigration(A),
          schemaMigration(B, { down: boom }),
          dataMigration(C)
        )
          .down({ yes: true })
          .catch(() => {});
      }
      expect(await recorded()).toEqual([
        [A, 'applied', 1],
        [B, status, 1],
        [C, 'applied', 2],
      ]);
    });

    it('is all that rollback reverts, before the highest batch', async () => {
      const runner = runnerWith(...all);

      await expect(runner.rollback({ yes: true })).resolves.toEqual({
        confirmed: true,
        ids: [B],
      });
      expect(await statuses()).toEqual({ [A]: 'applied', [C]: 'applied' });

      await expect(runner.rollback({ yes: true })).resolves.toEqual({
        confirmed: true,
        ids: [C],
      });
      expect(await statuses()).toEqual({ [A]: 'applied' });
    });

    it('is all that rollback lists without yes', async () => {
      const before = await recorded();

      await expect(
        runnerWith(...all).rollback({ yes: false })
      ).resolves.toEqual({ confirmed: false, ids: [B] });

      expect(await recorded()).toEqual(before);
    });

    it('is what down reverts first', async () => {
      await expect(runnerWith(...all).down({ yes: true })).resolves.toEqual({
        confirmed: true,
        ids: [B],
      });
    });
  }
);

describe('a batch that started with a retried migration', () => {
  // C runs before the older B.
  async function applyRetried() {
    await failUp(C);
    const runner = runnerWith(dataMigration(B), schemaMigration(C));
    await expect(runner.up()).resolves.toEqual([C, B]);
    return runner;
  }

  it('is rolled back in reverse order of application', async () => {
    const runner = await applyRetried();

    await expect(runner.rollback({ yes: true })).resolves.toHaveProperty(
      'ids',
      [B, C]
    );
  });

  it('has the migration applied last reverted by down', async () => {
    const runner = await applyRetried();

    await expect(runner.down({ yes: true })).resolves.toHaveProperty('ids', [
      B,
    ]);
  });

  it('does not depend on the clock', async () => {
    const runner = await applyRetried();
    await changelog(database.db).updateMany(
      {},
      { $set: { appliedAt: new Date(0) } }
    );

    await expect(runner.rollback({ yes: false })).resolves.toHaveProperty(
      'ids',
      [B, C]
    );
  });
});

describe('refusing a revert', () => {
  it('keeps a non-empty collection and the entry as they were', async () => {
    const runner = runnerWith(createWidgets);
    await runner.up();
    const widgets = database.db.collection('widgets');
    await widgets.insertOne({ sku: '1' });
    const before = await entry(A);

    await expect(runner.down({ yes: true })).rejects.toThrow(
      new RegExp(`${A}.*widgets is not empty`)
    );

    expect(await widgets.countDocuments()).toBe(1);
    expect(await entry(A)).toEqual(before);
  });

  it('can be reverted once the reason is gone', async () => {
    const runner = runnerWith(createWidgets);
    await runner.up();
    const widgets = database.db.collection('widgets');
    await widgets.insertOne({ sku: '1' });
    await runner.down({ yes: true }).catch(() => {});
    await widgets.deleteMany({});

    await runner.down({ yes: true });

    expect(await widgetIndexes()).toBeUndefined();
  });

  it('does not block up', async () => {
    const refusing = schemaMigration(A, { down: refuse });
    await runnerWith(refusing).up();
    await runnerWith(refusing)
      .down({ yes: true })
      .catch(() => {});

    await expect(runnerWith(refusing, dataMigration(B)).up()).resolves.toEqual([
      B,
    ]);
  });

  it('recognizes a RevertRefusedError from another copy of the module', async () => {
    // What a second copy of migration.ts (src next to dist) throws.
    const fromOtherCopy = () =>
      Object.assign(new Error('refused by another copy'), {
        [Symbol.for('@jrposada/server-migrations/RevertRefusedError')]: true,
      });
    const refusing = schemaMigration(A, {
      down: async () => {
        throw fromOtherCopy();
      },
    });
    await runnerWith(refusing).up();

    await expect(runnerWith(refusing).down({ yes: true })).rejects.toThrow(
      /another copy/
    );

    expect(await statuses()).toEqual({ [A]: 'applied' });
    await expect(runnerWith(refusing, dataMigration(B)).up()).resolves.toEqual([
      B,
    ]);
  });

  it('restores applying, which up retries', async () => {
    await failUp(A);
    const runner = runnerWith(schemaMigration(A, { down: refuse }));

    await expect(runner.down({ yes: true })).rejects.toThrow(/on purpose/);
    expect(await statuses()).toEqual({ [A]: 'applying' });

    await expect(runner.up()).resolves.toEqual([A]);
  });

  it('keeps reverting, which still blocks up', async () => {
    await failDown(A);
    const runner = runnerWith(schemaMigration(A, { down: refuse }));

    await expect(runner.down({ yes: true })).rejects.toThrow(/on purpose/);

    expect(await statuses()).toEqual({ [A]: 'reverting' });
    await expect(runner.up()).rejects.toThrow(A);
  });

  it('stops a rollback, keeping what it already reverted', async () => {
    const down = vi.fn(async () => {});
    const runner = runnerWith(
      schemaMigration(A, { down }),
      schemaMigration(B, { down: refuse }),
      schemaMigration(C)
    );
    await runner.up();

    await expect(runner.rollback({ yes: true })).rejects.toThrow(B);

    expect(down).not.toHaveBeenCalled();
    expect(await statuses()).toEqual({ [A]: 'applied', [B]: 'applied' });
  });

  it('does not restore the status after losing the lock', async () => {
    const runner = runnerWith(
      schemaMigration(A, {
        async down() {
          await loseLock();
          await refuse();
        },
      })
    );
    await runner.up();

    await expect(runner.down({ yes: true })).rejects.toThrow(/lost the lock/);

    expect(await statuses()).toEqual({ [A]: 'reverting' });
  });
});

describe('status', () => {
  it.each([
    ['applying', failUp],
    ['reverting', failDown],
  ])('shows a migration in %s', async (state, leaveIncomplete) => {
    await leaveIncomplete(A);

    await expect(runnerWith(schemaMigration(A)).status()).resolves.toEqual([
      expect.objectContaining({ id: A, state }),
    ]);
  });
});
