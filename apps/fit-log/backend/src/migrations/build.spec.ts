import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { loadMigrations } from '@jrposada/server-migrations/runner/discovery';
import type { TestDatabase } from '@jrposada/server-migrations/testing/test-database';
import { createTestDatabase } from '@jrposada/server-migrations/testing/test-database';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const PACKAGE_DIR = path.resolve(import.meta.dirname, '../..');
const DIST_MIGRATIONS = path.join(PACKAGE_DIR, 'dist/migrations');
const PLAN_MIGRATION = '20261227120000-add-boulder-v6-v7-plan';
const BUILD_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 30_000;

const exec = promisify(execFile);

function build() {
  return exec('pnpm', ['run', 'build'], { cwd: PACKAGE_DIR });
}

/** Always with an explicit endpoint: the dev command also reads a dotenv file. */
async function run(
  command: string,
  args: string[],
  endpoint: string
): Promise<{ code: number; output: string }> {
  const options = {
    cwd: PACKAGE_DIR,
    env: { ...process.env, DATABASE_ENDPOINT: endpoint },
  };
  try {
    const { stdout, stderr } = await exec(command, args, options);
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const { code, stdout, stderr } = error as {
      code: number;
      stdout: string;
      stderr: string;
    };
    return { code, output: stdout + stderr };
  }
}

let database: TestDatabase;

/** The command a deploy runs, from the image's working directory. */
function migrate(...args: string[]) {
  return run(
    'node_modules/.bin/migrate',
    ['--dir', 'dist/migrations/files', ...args],
    database.uri
  );
}

function countPlans() {
  return database.db.collection('trainingplans').countDocuments();
}

beforeAll(async () => {
  await build();
}, BUILD_TIMEOUT_MS);

beforeEach(async () => {
  database = await createTestDatabase();
});

afterEach(async () => {
  await database.close();
});

describe('the built migrations', { timeout: RUN_TIMEOUT_MS }, () => {
  it('apply, list and roll back', async () => {
    await expect(migrate('up')).resolves.toHaveProperty('code', 0);
    expect(await countPlans()).toBe(1);

    const status = await migrate('status');
    expect(status.code).toBe(0);
    expect(status.output).toMatch(
      new RegExp(`${PLAN_MIGRATION} +data +applied +batch 1 +\\d{4}-`)
    );

    await expect(migrate('rollback', '--yes')).resolves.toHaveProperty(
      'code',
      0
    );
    expect(await countPlans()).toBe(0);
    expect(await database.db.collection('_migrations').countDocuments()).toBe(
      0
    );
  });
});

describe('the development command', { timeout: RUN_TIMEOUT_MS }, () => {
  it('runs from source', async () => {
    const { code, output } = await run(
      'pnpm',
      ['migrate', 'status'],
      database.uri
    );

    expect(code).toBe(0);
    expect(output).toMatch(new RegExp(`${PLAN_MIGRATION} +data +pending`));
  });
});

describe('the build', () => {
  /** Every file under dist/migrations with a hash of its content. */
  async function snapshot() {
    const entries = await fs.readdir(DIST_MIGRATIONS, {
      recursive: true,
      withFileTypes: true,
    });
    const files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort();
    return Promise.all(
      files.map(async (file) => [
        path.relative(DIST_MIGRATIONS, file),
        createHash('sha256')
          .update(await fs.readFile(file))
          .digest('hex'),
      ])
    );
  }

  it('writes the checksums of the sources', async () => {
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(DIST_MIGRATIONS, 'files/manifest.json'),
        'utf8'
      )
    );

    const loaded = await loadMigrations(
      path.join(import.meta.dirname, 'files')
    );
    expect(manifest).toEqual(
      Object.fromEntries(loaded.map(({ id, checksum }) => [id, checksum]))
    );
  });

  it('leaves specs, test utilities and migration infrastructure out', async () => {
    const files = await fs.readdir(path.join(PACKAGE_DIR, 'dist'), {
      recursive: true,
    });

    expect(files).toContain(`migrations/files/${PLAN_MIGRATION}/index.js`);
    expect(
      files.filter((file) =>
        /\.spec\.|test-utils|^migrate\.js$|^migrations\/runner/.test(file)
      )
    ).toEqual([]);
  });

  it(
    'gives the same output when run twice with no source change',
    async () => {
      const first = await snapshot();

      await build();

      expect(await snapshot()).toEqual(first);
      expect(first.map(([file]) => file)).toEqual(
        expect.arrayContaining([
          'files/manifest.json',
          `files/${PLAN_MIGRATION}/index.js`,
        ])
      );
    },
    BUILD_TIMEOUT_MS
  );

  it(
    'removes a migration that is no longer in the source',
    async () => {
      const gone = path.join(DIST_MIGRATIONS, 'files/20260101000000-gone');
      await fs.mkdir(gone);
      await fs.writeFile(path.join(gone, 'index.js'), '');

      await build();

      await expect(fs.access(gone)).rejects.toThrow('ENOENT');
    },
    BUILD_TIMEOUT_MS
  );
});
