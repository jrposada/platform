import path from 'node:path';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The logger package only exports dist/, which a plain install doesn't build.
    alias: [
      {
        find: /^@jrposada\/server-logger\/(.*)$/,
        replacement: path.resolve(import.meta.dirname, '../logger/src/$1.ts'),
      },
    ],
  },
  test: {
    include: ['src/**/*.spec.ts'],
  },
});
