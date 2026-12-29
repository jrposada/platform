import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

import type { mongo } from 'mongoose';

export type LockTimings = { ttlMs: number; renewEveryMs: number };

export const DEFAULT_LOCK_TIMINGS: LockTimings = {
  ttlMs: 5 * 60_000,
  renewEveryMs: 60_000,
};

type LockDocument = {
  _id: string;
  token: string;
  holder: string;
  expiresAt: Date;
};

export type MigrationLock = {
  /**
   * Renews the lock and runs `fn` in one transaction, so nothing commits once
   * the lock was lost. `fn` can run more than once.
   */
  transaction<T>(fn: (session: mongo.ClientSession) => Promise<T>): Promise<T>;
  /**
   * Keeps renewing the lock while `work` runs. Rejects as soon as a renewal
   * fails, without waiting for `work`.
   */
  keepAlive<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Rejects, leaving the lock to expire by itself, while work given up by
   * `keepAlive` is still pending: another run must not start under it.
   */
  release(): Promise<void>;
};

const LOCK_ID = 'migrations';

/** By server time: runners' clocks can differ. */
function expiryIn(ttlMs: number) {
  return { $add: ['$$NOW', ttlMs] };
}

export async function acquireLock({
  client,
  db,
  timings: { ttlMs, renewEveryMs } = DEFAULT_LOCK_TIMINGS,
}: {
  client: mongo.MongoClient;
  db: mongo.Db;
  timings?: LockTimings;
}): Promise<MigrationLock> {
  const locks = db.collection<LockDocument>('_migrations_lock');
  const token = randomUUID();
  const holder = `${os.hostname()}:${process.pid}`;

  // One atomic operation: insert, take over an expired lock, or leave a held
  // one as it is. The returned token tells which.
  const lock = await locks.findOneAndUpdate(
    { _id: LOCK_ID },
    [
      {
        $replaceWith: {
          $cond: [
            { $lte: [{ $ifNull: ['$expiresAt', new Date(0)] }, '$$NOW'] },
            {
              _id: LOCK_ID,
              token: { $literal: token },
              holder: { $literal: holder },
              expiresAt: expiryIn(ttlMs),
            },
            '$$ROOT',
          ],
        },
      },
    ],
    { upsert: true, returnDocument: 'after' }
  );
  if (lock?.token !== token) {
    throw new Error(
      `Another migration run holds the lock: ${lock?.holder}, until ${lock?.expiresAt.toISOString()}.`
    );
  }

  let pendingWork = 0;

  async function renew(session?: mongo.ClientSession): Promise<void> {
    const { matchedCount } = await locks.updateOne(
      { _id: LOCK_ID, token },
      [{ $set: { expiresAt: expiryIn(ttlMs) } }],
      { session }
    );
    if (matchedCount === 0) {
      throw new Error('This run lost the lock: another one took it over.');
    }
  }

  async function renewUntil(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await sleep(renewEveryMs, undefined, { signal }).catch(() => {});
      if (!signal.aborted) await renew();
    }
  }

  return {
    transaction: (fn) =>
      client.withSession((session) =>
        session.withTransaction(
          async () => {
            await renew(session);
            return fn(session);
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          }
        )
      ),

    async keepAlive(work) {
      const done = new AbortController();
      const renewals = renewUntil(done.signal);
      pendingWork++;
      // The async wrapper also turns a synchronous throw into a rejection.
      const working = (async () => work())().finally(() => pendingWork--);
      // It may still fail after a failed renewal already ended this call.
      working.catch(() => {});
      try {
        // Renewals only settle first by failing.
        await Promise.race([working, renewals]);
        return await working;
      } finally {
        done.abort();
        // One in flight would conflict with the caller's next transaction,
        // which checks the lock again anyway.
        await renewals.catch(() => {});
      }
    },

    async release() {
      if (pendingWork > 0) {
        throw new Error(
          'work of this run is still pending, so the lock is left to expire.'
        );
      }
      await locks.deleteOne({ _id: LOCK_ID, token });
    },
  };
}
