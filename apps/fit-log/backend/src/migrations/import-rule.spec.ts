import path from 'node:path';

import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, '../..') });

/** Import violations of a migration file with this source. */
async function lintMigration(source: string) {
  const [result] = await eslint.lintText(`${source}\n`, {
    filePath: 'src/migrations/files/20270101000000-a/index.ts',
  });
  return result?.messages.filter(({ ruleId }) =>
    ruleId?.endsWith('no-restricted-imports')
  );
}

describe('the import rule for migration files', () => {
  it.each([
    "import { defineMigration } from '@jrposada/server-migrations/migration';",
    "import { plan } from './plan.ts';",
    "import type { mongo } from 'mongoose';",
  ])('allows %s', async (source) => {
    await expect(lintMigration(source)).resolves.toEqual([]);
  });

  it.each([
    "import { mongo } from 'mongoose';",
    "import fs from 'node:fs';",
    "import { TrainingPlan } from '../../../data/models/training-plan.ts';",
    "import type { ITrainingPlan } from '../../../data/models/training-plan.ts';",
    "import { acquireLock } from '@jrposada/server-migrations/runner/lock';",
    "import { defineMigration } from '../../runner/migration.ts';",
  ])('rejects %s', async (source) => {
    await expect(lintMigration(source)).resolves.toHaveLength(1);
  });
});
