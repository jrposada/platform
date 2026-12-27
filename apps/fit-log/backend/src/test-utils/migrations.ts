import type { LoadedMigration } from '../migrations/runner/discovery.ts';
import type {
  DataMigration,
  SchemaMigration,
} from '../migrations/runner/migration.ts';

type ThingDocument = { _id: string };

/** A migration as discovery loads it. Override what the test is about. */
export function dataMigration(
  id: string,
  {
    checksum = 'c1',
    ...overrides
  }: Partial<DataMigration> & { checksum?: string } = {}
): LoadedMigration {
  return {
    id,
    checksum,
    migration: {
      type: 'data',
      // Its write is one document in `things`, named like the migration.
      async up({ db, session }) {
        await db
          .collection<ThingDocument>('things')
          .insertOne({ _id: id }, { session });
      },
      async down({ db, session }) {
        await db
          .collection<ThingDocument>('things')
          .deleteOne({ _id: id }, { session });
      },
      ...overrides,
    },
  };
}

/** Like `dataMigration`, but does nothing unless told to. */
export function schemaMigration(
  id: string,
  {
    checksum = 'c1',
    ...overrides
  }: Partial<SchemaMigration> & { checksum?: string } = {}
): LoadedMigration {
  return {
    id,
    checksum,
    migration: {
      type: 'schema',
      async up() {},
      async down() {},
      ...overrides,
    },
  };
}
