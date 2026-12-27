import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataMigration } from '../../test-utils/migrations.ts';
import type { TestDatabase } from '../../test-utils/test-database.ts';
import { createTestDatabase } from '../../test-utils/test-database.ts';
import { changelog } from './changelog.ts';
import type { LoadedMigration } from './discovery.ts';
import { acquireLock } from './lock.ts';
import { createRunner } from './runner.ts';

const A = '20270101000000-a';
const B = '20270102000000-b';
const C = '20270103000000-c';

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

async function things() {
  const documents = await database.db
    .collection('things')
    .find()
    .sort({ _id: 1 })
    .toArray();
  return documents.map(({ _id }) => _id);
}

/** Each applied migration with its batch. */
async function batches() {
  const entries = await changelog(database.db).find().toArray();
  return Object.fromEntries(entries.map(({ _id, batch }) => [_id, batch]));
}

describe('up', () => {
  it('applies pending migrations in name order as one batch', async () => {
    const applied: string[] = [];
    const recorded = (id: string) =>
      dataMigration(id, {
        up: async () => {
          applied.push(id);
        },
      });

    await expect(runnerWith(recorded(B), recorded(A)).up()).resolves.toEqual([
      A,
      B,
    ]);

    expect(applied).toEqual([A, B]);
    expect(await batches()).toEqual({ [A]: 1, [B]: 1 });
  });

  it('records what it applied', async () => {
    await runnerWith(dataMigration(A, { checksum: 'abc' })).up();

    expect(await things()).toEqual([A]);
    expect(await changelog(database.db).find().toArray()).toEqual([
      {
        _id: A,
        type: 'data',
        status: 'applied',
        checksum: 'abc',
        batch: 1,
        position: 1,
        appliedAt: expect.any(Date),
        durationMs: expect.any(Number),
      },
    ]);
  });

  it('gives the next run a new batch', async () => {
    await runnerWith(dataMigration(A)).up();
    await runnerWith(dataMigration(A), dataMigration(B)).up();

    expect(await batches()).toEqual({ [A]: 1, [B]: 2 });
  });

  it('does nothing when everything is applied', async () => {
    const up = vi.fn(async () => {});
    const runner = runnerWith(dataMigration(A, { up }));
    await runner.up();

    await expect(runner.up()).resolves.toEqual([]);

    expect(up).toHaveBeenCalledOnce();
  });

  it('stops at a failing migration, keeping only the earlier ones', async () => {
    const boom = new Error('boom');
    const failing = dataMigration(B, {
      async up({ db, session }) {
        await db.collection('things').insertOne({}, { session });
        throw boom;
      },
    });

    const error = await runnerWith(dataMigration(A), failing, dataMigration(C))
      .up()
      .catch((reason: Error) => reason);

    expect(error).toHaveProperty('message', expect.stringContaining(B));
    expect(error).toHaveProperty('cause', boom);
    expect(await things()).toEqual([A]);
    expect(await batches()).toEqual({ [A]: 1 });
  });

  it('continues after a failure, as a new batch', async () => {
    const failing = dataMigration(B, {
      async up() {
        throw new Error('boom');
      },
    });
    await runnerWith(dataMigration(A), failing, dataMigration(C))
      .up()
      .catch(() => {});

    await expect(
      runnerWith(dataMigration(A), dataMigration(B), dataMigration(C)).up()
    ).resolves.toEqual([B, C]);

    expect(await batches()).toEqual({ [A]: 1, [B]: 2, [C]: 2 });
  });

  it('stores the state that up returns', async () => {
    const up = async () => ({ inserted: true });
    await runnerWith(dataMigration(A, { up })).up();

    const entry = await changelog(database.db).findOne({ _id: A });

    expect(entry?.state).toEqual({ inserted: true });
  });

  it('retries a transaction that hits a write conflict', async () => {
    const counters = database.db.collection<{ _id: string; n: number }>(
      'counters'
    );
    await counters.insertOne({ _id: 'x', n: 0 });
    let conflicts = 0;
    const migration = dataMigration(A, {
      async up({ session }) {
        await counters.findOne({ _id: 'x' }, { session });
        if (conflicts === 0) {
          conflicts++;
          await counters.updateOne({ _id: 'x' }, { $inc: { n: 10 } });
        }
        await counters.updateOne({ _id: 'x' }, { $inc: { n: 1 } }, { session });
      },
    });

    await runnerWith(migration).up();

    expect(await counters.findOne({ _id: 'x' })).toEqual({ _id: 'x', n: 11 });
    expect(await batches()).toEqual({ [A]: 1 });
  });

  it('refuses to start when an applied migration changed', async () => {
    await runnerWith(dataMigration(A)).up();

    await expect(
      runnerWith(dataMigration(A, { checksum: 'c2' }), dataMigration(B)).up()
    ).rejects.toThrow(A);

    expect(await batches()).toEqual({ [A]: 1 });
  });

  it('warns about an applied migration that is not on disk', async () => {
    await runnerWith(dataMigration(A)).up();

    await expect(runnerWith(dataMigration(B)).up()).resolves.toEqual([B]);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(A));
  });

  it('applies an older pending migration with a warning', async () => {
    await runnerWith(dataMigration(B)).up();

    await expect(
      runnerWith(dataMigration(A), dataMigration(B)).up()
    ).resolves.toEqual([A]);

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(A));
  });

  it('applies each migration once when two runs start together', async () => {
    const up = vi.fn(async () => {});
    const migrations = [dataMigration(A, { up }), dataMigration(B, { up })];
    const run = () => runnerWith(...migrations).up();

    const results = await Promise.allSettled([run(), run()]);

    expect(results.map(({ status }) => status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({
        message: expect.stringMatching(/holds the lock/),
      }),
    });
    expect(up).toHaveBeenCalledTimes(2);
  });

  it('logs what it applied', async () => {
    await runnerWith(dataMigration(A)).up();

    expect(log.info.mock.calls).toEqual([
      [`Applying ${A} (data)`],
      [`Applied ${A}`],
    ]);
  });

  it('warns about nothing in an ordinary run', async () => {
    await runnerWith(dataMigration(A)).up();
    await runnerWith(dataMigration(A), dataMigration(B)).up();

    expect(log.warn).not.toHaveBeenCalled();
  });

  it('prefixes what a migration logs with its id', async () => {
    const migration = dataMigration(A, {
      up: async (context) => context.log('hello'),
    });
    await runnerWith(migration).up();

    expect(log.info).toHaveBeenCalledWith(`${A}: hello`);
  });
});

describe('status', () => {
  it('lists applied, pending, changed and unknown migrations', async () => {
    await runnerWith(dataMigration(A), dataMigration(B)).up();

    const statuses = await runnerWith(
      dataMigration(B, { checksum: 'c2' }),
      dataMigration(C)
    ).status();

    const applied = {
      type: 'data',
      state: 'applied',
      batch: 1,
      appliedAt: expect.any(Date),
    };
    expect(statuses).toEqual([
      { ...applied, id: A, changed: false, unknown: true },
      { ...applied, id: B, changed: true, unknown: false },
      { id: C, type: 'data', state: 'pending', changed: false, unknown: false },
    ]);
  });

  it('works while another run holds the lock', async () => {
    await acquireLock({ client: database.client, db: database.db });

    await expect(runnerWith(dataMigration(A)).status()).resolves.toHaveLength(
      1
    );
  });

  it('writes nothing', async () => {
    await runnerWith(dataMigration(A)).status();

    expect(await database.db.listCollections().toArray()).toEqual([]);
  });
});
