import { describe, expect, expectTypeOf, it } from 'vitest';

import { defineMigration, RevertRefusedError } from './migration.ts';
import { isRevertRefusedError } from './runner/revert-refused.ts';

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

describe('RevertRefusedError', () => {
  it('is branded, so another copy of this module recognizes it', () => {
    expect(isRevertRefusedError(new RevertRefusedError('x'))).toBe(true);
    expect(isRevertRefusedError(new Error('x'))).toBe(false);
    expect(isRevertRefusedError(undefined)).toBe(false);
  });
});
