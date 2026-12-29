import path from 'node:path';

import { defineConfig } from 'vitest/config';

const MIGRATIONS_SRC = path.resolve(
  import.meta.dirname,
  '../../../packages/server/migrations/src'
);

export default defineConfig({
  resolve: {
    // These packages only export dist/, which a plain install doesn't build.
    alias: [
      {
        find: /^@jrposada\/fit-log-shared\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, '../shared/src/$1.ts'),
      },
      {
        find: /^@jrposada\/server-migrations\/(.*)$/,
        replacement: `${MIGRATIONS_SRC}/$1.ts`,
      },
    ],
  },
  test: {
    include: ['src/**/*.spec.ts'],
    globalSetup: [`${MIGRATIONS_SRC}/testing/mongo-global-setup.ts`],
  },
});
