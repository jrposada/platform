import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { TestDatabase } from '../../test-utils/test-database.ts';
import { createTestDatabase } from '../../test-utils/test-database.ts';
import type { LockTimings } from './lock.ts';
import { acquireLock } from './lock.ts';

const EXPIRES_FAST: LockTimings = { ttlMs: 50, renewEveryMs: 10_000 };
const RENEWS_FAST: LockTimings = { ttlMs: 500, renewEveryMs: 100 };

let database: TestDatabase;

beforeEach(async () => {
  database = await createTestDatabase();
});

afterEach(async () => {
  await database.close();
});

function acquire(timings?: LockTimings) {
  return acquireLock({ client: database.client, db: database.db, timings });
}

function lockCollection() {
  return database.db.collection('_migrations_lock');
}

/**
 * Fails the next renewal, and the driver's retry of it, while the server keeps
 * the lock as it is. Resolves once `work` was given up because of that.
 */
async function loseConnectionDuring(work: Promise<unknown>) {
  await database.client.db('admin').command({
    configureFailPoint: 'failCommand',
    mode: { times: 2 },
    data: {
      failCommands: ['update'],
      closeConnection: true,
      namespace: `${database.db.databaseName}._migrations_lock`,
    },
  });
  await expect(work).rejects.toThrow(/connection .* closed/);
}

describe('acquireLock', () => {
  it('lets exactly one of 20 simultaneous callers in', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => acquire())
    );

    const rejections = results.filter(({ status }) => status === 'rejected');
    expect(rejections).toHaveLength(19);
    for (const { reason } of rejections as PromiseRejectedResult[]) {
      expect(reason.message).toMatch(/holds the lock/);
    }
  });

  it('names the holder and the expiry when held', async () => {
    await acquire();

    const error = await acquire().catch((reason: Error) => reason);

    expect(error).toHaveProperty(
      'message',
      expect.stringContaining(`${os.hostname()}:${process.pid}`)
    );
    expect(error).toHaveProperty(
      'message',
      expect.stringMatching(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/)
    );
  });

  it('expires 5 minutes ahead by default', async () => {
    await acquire();

    const lock = await lockCollection().findOne();

    const remainingMs = lock?.expiresAt.getTime() - Date.now();
    expect(remainingMs).toBeGreaterThan(290_000);
    expect(remainingMs).toBeLessThanOrEqual(301_000);
  });

  it('takes over an expired lock', async () => {
    await acquire(EXPIRES_FAST);
    await sleep(100);

    await expect(acquire()).resolves.toBeDefined();
  });

  it('can be acquired again after release', async () => {
    const lock = await acquire();
    await lock.release();

    await expect(acquire()).resolves.toBeDefined();
  });
});

describe('release', () => {
  it("keeps the new holder's lock when this one was lost", async () => {
    const lost = await acquire(EXPIRES_FAST);
    await sleep(100);
    await acquire();

    await lost.release();

    await expect(acquire()).rejects.toThrow(/holds the lock/);
  });

  it('leaves the lock to expire while work is still pending', async () => {
    const lock = await acquire(RENEWS_FAST);
    const pending = Promise.withResolvers<void>();
    await loseConnectionDuring(lock.keepAlive(() => pending.promise));

    await expect(lock.release()).rejects.toThrow(/still pending/);
    await expect(acquire()).rejects.toThrow(/holds the lock/);

    pending.resolve();
  });

  it('releases the lock once the work has settled', async () => {
    const lock = await acquire(RENEWS_FAST);
    const pending = Promise.withResolvers<void>();
    await loseConnectionDuring(lock.keepAlive(() => pending.promise));
    pending.resolve();
    await sleep(0);

    await lock.release();

    await expect(acquire()).resolves.toBeDefined();
  });
});

describe('transaction', () => {
  it('renews the lock', async () => {
    const lock = await acquire();
    const before = await lockCollection().findOne();
    await sleep(20);

    await lock.transaction(async () => {});

    const after = await lockCollection().findOne();
    expect(after?.expiresAt.getTime()).toBeGreaterThan(
      before?.expiresAt.getTime()
    );
  });

  it('cannot commit after losing the lock', async () => {
    const lost = await acquire(EXPIRES_FAST);
    await sleep(100);
    await acquire();

    await expect(
      lost.transaction((session) =>
        database.db.collection('things').insertOne({}, { session })
      )
    ).rejects.toThrow(/lost the lock/);

    expect(await database.db.collection('things').countDocuments()).toBe(0);
  });
});

describe('keepAlive', () => {
  it('counts work that throws synchronously as settled', async () => {
    const lock = await acquire();

    await expect(
      lock.keepAlive(() => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    await expect(lock.release()).resolves.toBeUndefined();
  });

  it('holds the lock past its ttl', async () => {
    const lock = await acquire(RENEWS_FAST);

    const work = lock.keepAlive(async () => {
      await sleep(1200);
      return 'done';
    });
    await sleep(900);

    await expect(acquire()).rejects.toThrow(/holds the lock/);
    await expect(work).resolves.toBe('done');
  });

  it('rejects when the lock is taken', async () => {
    const lock = await acquire(RENEWS_FAST);

    const work = lock.keepAlive(async () => {
      await lockCollection().updateOne({}, { $set: { token: 'other' } });
      return new Promise(() => {});
    });

    await expect(work).rejects.toThrow(/lost the lock/);
  });

  it('handles work that fails after the lock was lost', async () => {
    const lock = await acquire(RENEWS_FAST);
    const pending = Promise.withResolvers<void>();

    const work = lock.keepAlive(async () => {
      await lockCollection().updateOne({}, { $set: { token: 'other' } });
      return pending.promise;
    });
    await expect(work).rejects.toThrow(/lost the lock/);

    // Unhandled, this would fail the whole run.
    pending.reject(new Error('too late'));
    await sleep(10);
  });
});
