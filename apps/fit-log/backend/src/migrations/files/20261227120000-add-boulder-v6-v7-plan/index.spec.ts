import path from 'node:path';

import { trainingPlanSchema } from '@jrposada/fit-log-shared/models/training-plans/training-plan';
import { RevertRefusedError } from '@jrposada/server-migrations/migration';
import { loadMigrations } from '@jrposada/server-migrations/runner/discovery';
import type { Runner } from '@jrposada/server-migrations/runner/runner';
import { createRunner } from '@jrposada/server-migrations/runner/runner';
import type { TestDatabase } from '@jrposada/server-migrations/testing/test-database';
import { createTestDatabase } from '@jrposada/server-migrations/testing/test-database';
import mongoose from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { plan } from './plan.ts';

const ID = path.basename(import.meta.dirname);

let database: TestDatabase;
let runner: Runner;

beforeEach(async () => {
  database = await createTestDatabase();
  const all = await loadMigrations(path.dirname(import.meta.dirname));
  runner = createRunner({
    client: database.client,
    migrations: all.filter(({ id }) => id === ID),
    log: { info: vi.fn(), warn: vi.fn() },
  });
});

afterEach(async () => {
  await database.close();
});

function plans() {
  return database.db.collection('trainingplans');
}

function entries() {
  return database.db.collection('_migrations').find().toArray();
}

/** The same plan, as another seed run would have stored it. */
const reseeded = {
  ...plan,
  _id: new mongoose.mongo.ObjectId(),
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe('the payload', () => {
  it('passes the current trainingPlanSchema', () => {
    const { _id, createdAt, updatedAt, ...content } = plan;

    expect([_id, createdAt, updatedAt]).not.toContain(undefined);
    expect(trainingPlanSchema.safeParse(content).error?.issues).toBeUndefined();
  });
});

describe('up', () => {
  it('inserts the plan with its _id and timestamps', async () => {
    await runner.up();

    expect(await plans().find().toArray()).toEqual([plan]);
    expect(await entries()).toEqual([
      expect.objectContaining({ _id: ID, state: { inserted: true } }),
    ]);
  });

  it('adopts an equal plan', async () => {
    await plans().insertOne(reseeded);

    await runner.up();

    expect(await plans().find().toArray()).toEqual([reseeded]);
    expect(await entries()).toEqual([
      expect.objectContaining({ _id: ID, state: { inserted: false } }),
    ]);
  });

  it('fails on a different plan without overwriting it', async () => {
    const other = { ...reseeded, name: 'Other' };
    await plans().insertOne(other);

    await expect(runner.up()).rejects.toThrow(plan.id);

    expect(await plans().find().toArray()).toEqual([other]);
    expect(await entries()).toEqual([]);
  });
});

describe('down', () => {
  it('removes the plan, which up inserts again', async () => {
    await runner.up();

    await runner.down({ yes: true });
    expect(await plans().countDocuments()).toBe(0);

    await runner.up();
    expect(await plans().find().toArray()).toEqual([plan]);
  });

  it('leaves an adopted plan in place', async () => {
    await plans().insertOne(reseeded);
    await runner.up();

    await runner.down({ yes: true });

    expect(await plans().find().toArray()).toEqual([reseeded]);
    expect(await entries()).toEqual([]);
  });

  it.each([
    [
      'an enrollment references the plan',
      () =>
        database.db
          .collection('planenrollments')
          .insertOne({ planId: 'boulder-v6-v7-12wk', status: 'abandoned' }),
    ],
    [
      'the plan was changed since',
      () => plans().updateOne({}, { $set: { name: 'Other' } }),
    ],
    ['the plan was deleted since', () => plans().deleteOne({})],
  ])('refuses when %s', async (_, change) => {
    await runner.up();
    await change();
    const before = await plans().find().toArray();

    await expect(runner.down({ yes: true })).rejects.toHaveProperty(
      'cause',
      expect.any(RevertRefusedError)
    );

    expect(await plans().find().toArray()).toEqual(before);
    expect(await entries()).toHaveLength(1);
  });
});
