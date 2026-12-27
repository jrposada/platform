import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dataMigration } from '../../test-utils/migrations.ts';
import type { TestDatabase } from '../../test-utils/test-database.ts';
import { createTestDatabase } from '../../test-utils/test-database.ts';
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

async function idsIn(collection: string) {
  const documents = await database.db
    .collection(collection)
    .find()
    .sort({ _id: 1 })
    .toArray();
  return documents.map(({ _id }) => _id);
}

/** Migrations whose `down` calls are recorded in `reverted`. */
function recordingMigrations(...ids: string[]) {
  const reverted: string[] = [];
  const migrations = ids.map((id) =>
    dataMigration(id, {
      down: async () => {
        reverted.push(id);
      },
    })
  );
  return { migrations, reverted };
}

function failingDown(id: string, error: Error) {
  return dataMigration(id, {
    async down({ db, session }) {
      await db.collection('things').deleteMany({}, { session });
      throw error;
    },
  });
}

describe('down', () => {
  it('reverts only the last applied migration', async () => {
    const runner = runnerWith(dataMigration(A), dataMigration(B));
    await runner.up();

    await expect(runner.down({ yes: true })).resolves.toEqual({
      confirmed: true,
      ids: [B],
    });

    expect(await idsIn('things')).toEqual([A]);
    expect(await idsIn('_migrations')).toEqual([A]);
  });

  it('picks the highest batch before the highest name', async () => {
    await runnerWith(dataMigration(B)).up();
    const runner = runnerWith(dataMigration(A), dataMigration(B));
    await runner.up();

    await runner.down({ yes: true });

    expect(await idsIn('_migrations')).toEqual([B]);
  });

  it('logs what it reverted', async () => {
    const runner = runnerWith(dataMigration(B));
    await runner.up();
    log.info.mockClear();

    await runner.down({ yes: true });

    expect(log.info.mock.calls).toEqual([
      [`Reverting ${B} (data)`],
      [`Reverted ${B}`],
    ]);
  });

  it('passes the stored state', async () => {
    const down = vi.fn(async () => {});
    const up = async () => ({ inserted: true });
    const runner = runnerWith(dataMigration(A, { up, down }));
    await runner.up();

    await runner.down({ yes: true });

    expect(down).toHaveBeenCalledWith(
      expect.objectContaining({ state: { inserted: true } })
    );
  });

  it('passes no state when up returned nothing', async () => {
    const down = vi.fn(async () => {});
    const runner = runnerWith(dataMigration(A, { down }));
    await runner.up();

    await runner.down({ yes: true });

    expect(down).toHaveBeenCalledWith(
      expect.objectContaining({ state: undefined })
    );
  });

  it('changes nothing when it fails', async () => {
    const boom = new Error('boom');
    const runner = runnerWith(failingDown(A, boom));
    await runner.up();

    const error = await runner
      .down({ yes: true })
      .catch((reason: Error) => reason);

    expect(error).toHaveProperty('message', expect.stringContaining(A));
    expect(error).toHaveProperty('cause', boom);
    expect(await idsIn('things')).toEqual([A]);
    expect(await idsIn('_migrations')).toEqual([A]);
  });

  it('ignores an unknown migration that is not the target', async () => {
    await runnerWith(dataMigration(A)).up();
    const runner = runnerWith(dataMigration(B));
    await runner.up();

    await expect(runner.down({ yes: true })).resolves.toHaveProperty('ids', [
      B,
    ]);
  });

  it('refuses when an applied migration changed', async () => {
    await runnerWith(dataMigration(A), dataMigration(B)).up();

    await expect(
      runnerWith(dataMigration(A, { checksum: 'c2' }), dataMigration(B)).down({
        yes: true,
      })
    ).rejects.toThrow(A);

    expect(await idsIn('_migrations')).toEqual([A, B]);
  });
});

describe('rollback', () => {
  it('reverts the whole last batch, newest first', async () => {
    const { migrations, reverted } = recordingMigrations(A, B, C);
    await runnerWith(...migrations.slice(0, 1)).up();
    const runner = runnerWith(...migrations);
    await runner.up();

    await expect(runner.rollback({ yes: true })).resolves.toEqual({
      confirmed: true,
      ids: [C, B],
    });

    expect(reverted).toEqual([C, B]);
    expect(await idsIn('_migrations')).toEqual([A]);
  });

  it('stops at the first failure and keeps what it reverted', async () => {
    const runner = runnerWith(
      dataMigration(A),
      failingDown(B, new Error('boom')),
      dataMigration(C)
    );
    await runner.up();

    await expect(runner.rollback({ yes: true })).rejects.toThrow(B);

    expect(await idsIn('things')).toEqual([A, B]);
    expect(await idsIn('_migrations')).toEqual([A, B]);
  });

  it('reverts nothing when a target is not on disk', async () => {
    await runnerWith(dataMigration(A), dataMigration(B)).up();

    await expect(
      runnerWith(dataMigration(B)).rollback({ yes: true })
    ).rejects.toThrow(new RegExp(`${A}.*newer image`));

    expect(await idsIn('_migrations')).toEqual([A, B]);
  });
});

describe('without yes', () => {
  it('reports what it would revert and changes nothing', async () => {
    const { migrations, reverted } = recordingMigrations(A, B);
    const runner = runnerWith(...migrations);
    await runner.up();
    // Held by another run: only reporting needs no lock.
    await acquireLock({ client: database.client, db: database.db });

    await expect(runner.down({ yes: false })).resolves.toEqual({
      confirmed: false,
      ids: [B],
    });
    await expect(runner.rollback({ yes: false })).resolves.toEqual({
      confirmed: false,
      ids: [B, A],
    });

    expect(reverted).toEqual([]);
    expect(await idsIn('_migrations')).toEqual([A, B]);
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('--yes'));
  });
});

describe('with nothing applied', () => {
  it.each([true, false])('has nothing to confirm (yes: %s)', async (yes) => {
    const runner = runnerWith(dataMigration(A));

    const nothing = { confirmed: true, ids: [] };
    await expect(runner.down({ yes })).resolves.toEqual(nothing);
    await expect(runner.rollback({ yes })).resolves.toEqual(nothing);
  });
});
