import path from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The shared package only exports dist/, which a plain install doesn't build.
    alias: [
      {
        find: /^@jrposada\/fit-log-shared\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, '../shared/src/$1.ts'),
      },
    ],
  },
  test: {
    include: ['src/**/*.spec.ts'],
    globalSetup: ['src/test-utils/mongo-global-setup.ts'],
  },
});
