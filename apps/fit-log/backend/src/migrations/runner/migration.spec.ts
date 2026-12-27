import { describe, expectTypeOf, it } from 'vitest';

import { defineMigration } from './migration.ts';

describe('defineMigration', () => {
  it('infers the state type from up', () => {
    defineMigration({
      type: 'data',
      async up({ session }) {
        return { inserted: session.hasEnded };
      },
      async down({ state }) {
        expectTypeOf(state).toEqualTypeOf<{ inserted: boolean }>();
      },
    });
  });

  it('gives a schema migration no session', () => {
    defineMigration({
      type: 'schema',
      // @ts-expect-error a schema migration doesn't run in a transaction
      async up({ session }) {
        return session;
      },
      async down() {},
    });
  });
});
