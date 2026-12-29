import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { inject } from 'vitest';

// Provided by mongo-global-setup.ts. Declared here, where it is read, so
// products that import only this module type-check it too.
declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
  }
}

/** A new, empty database on the run's shared replica set. */
export async function createTestDatabase() {
  const url = new URL(inject('mongoUri'));
  url.pathname = `/test-${randomUUID()}`;
  const uri = url.href;

  const client = new mongoose.mongo.MongoClient(uri);
  await client.connect();
  const db = client.db(undefined, { writeConcern: { w: 'majority' } });

  return {
    client,
    db,
    uri,
    close: async () => {
      await db.dropDatabase();
      await client.close();
    },
  };
}

export type TestDatabase = Awaited<ReturnType<typeof createTestDatabase>>;
