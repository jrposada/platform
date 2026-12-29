import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { checksumFolder } from './runner/checksum.ts';
import type { TestDatabase } from './testing/test-database.ts';
import { createTestDatabase } from './testing/test-database.ts';

const PACKAGE_DIR = path.dirname(import.meta.dirname);
const BIN = path.join(PACKAGE_DIR, 'bin/migrate.js');
const ID = '20270101000000-first';
const BUILD_TIMEOUT_MS = 120_000;
const RUN_TIMEOUT_MS = 30_000;

const exec = promisify(execFile);

let database: TestDatabase;
/** Holds a package.json, so the fixtures' index.js files are ES modules. */
let root: string;
/** The fixture migrations, under `root`. */
let dir: string;

/** Always with an explicit endpoint: the command reads it from the environment. */
async function migrate(
  args: string[],
  { cwd = root, endpoint = database.uri } = {}
): Promise<{ code: number; output: string }> {
  const options = {
    cwd,
    env: { ...process.env, DATABASE_ENDPOINT: endpoint },
  };
  try {
    const { stdout, stderr } = await exec('node', [BIN, ...args], options);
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

/** A data migration of one document in `things`, named like it. */
async function fixture(id: string, { failing = false } = {}) {
  const folder = path.join(dir, id);
  await fs.mkdir(folder);
  const up = failing
    ? `throw new Error('boom');`
    : `await db.collection('things').insertOne({ _id: '${id}' }, { session });`;
  await fs.writeFile(
    path.join(folder, 'index.js'),
    `export default {
  type: 'data',
  async up({ db, session }) { ${up} },
  async down({ db, session }) {
    await db.collection('things').deleteOne({ _id: '${id}' }, { session });
  },
};
`
  );
  // Built migrations need their checksums in a manifest.
  const { code, output } = await migrate(['manifest', dir, dir]);
  expect(output).toBe('');
  expect(code).toBe(0);
}

function count(collection: string) {
  return database.db.collection(collection).countDocuments();
}

beforeAll(async () => {
  await exec('pnpm', ['run', 'build'], { cwd: PACKAGE_DIR });
}, BUILD_TIMEOUT_MS);

beforeEach(async () => {
  database = await createTestDatabase();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'server-migrations-cli-'));
  await fs.writeFile(path.join(root, 'package.json'), '{ "type": "module" }');
  dir = path.join(root, 'migrations');
  await fs.mkdir(dir);
});

afterEach(async () => {
  await database.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe('migrate --dir', { timeout: RUN_TIMEOUT_MS }, () => {
  it('applies, lists and rolls back', async () => {
    await fixture(ID);

    await expect(migrate(['--dir', dir, 'up'])).resolves.toHaveProperty(
      'code',
      0
    );
    expect(await count('things')).toBe(1);

    const status = await migrate(['--dir', dir, 'status']);
    expect(status.code).toBe(0);
    expect(status.output).toMatch(
      new RegExp(`${ID} +data +applied +batch 1 +\\d{4}-`)
    );

    await expect(
      migrate(['--dir', dir, 'rollback', '--yes'])
    ).resolves.toHaveProperty('code', 0);
    expect(await count('things')).toBe(0);
    expect(await count('_migrations')).toBe(0);
  });

  it('exits 0 when there is nothing to migrate', async () => {
    await fixture(ID);
    await migrate(['--dir', dir, 'up']);

    await expect(migrate(['--dir', dir, 'up'])).resolves.toEqual({
      code: 0,
      output: expect.stringContaining('Nothing to migrate'),
    });
  });

  it('accepts a folder with no migrations', async () => {
    await expect(migrate(['--dir', dir, 'up'])).resolves.toEqual({
      code: 0,
      output: expect.stringContaining('Nothing to migrate'),
    });
  });

  it.each(['down', 'rollback'])(
    '%s without --yes exits 1 and names what it would revert',
    async (command) => {
      await fixture(ID);
      await migrate(['--dir', dir, 'up']);

      await expect(migrate(['--dir', dir, command])).resolves.toEqual({
        code: 1,
        output: expect.stringContaining(ID),
      });

      expect(await count('things')).toBe(1);
      expect(await count('_migrations')).toBe(1);
    }
  );

  it('down --yes reverts', async () => {
    await fixture(ID);
    await migrate(['--dir', dir, 'up']);

    await expect(
      migrate(['--dir', dir, 'down', '--yes'])
    ).resolves.toHaveProperty('code', 0);

    expect(await count('things')).toBe(0);
  });

  it('down exits 0 when nothing is applied', async () => {
    await fixture(ID);

    await expect(migrate(['--dir', dir, 'down'])).resolves.toHaveProperty(
      'code',
      0
    );
  });

  it('exits 1 and names a migration that fails', async () => {
    await fixture(ID, { failing: true });

    await expect(migrate(['--dir', dir, 'up'])).resolves.toEqual({
      code: 1,
      output: expect.stringContaining(`${ID} failed`),
    });

    expect(await count('_migrations')).toBe(0);
  });

  it('resolves --dir against the working directory', async () => {
    await fixture(ID);

    await expect(
      migrate(['--dir', 'migrations', 'up'], { cwd: root })
    ).resolves.toHaveProperty('code', 0);

    expect(await count('things')).toBe(1);
  });

  it('exits 1 without a DATABASE_ENDPOINT', async () => {
    await expect(
      migrate(['--dir', dir, 'status'], { endpoint: '' })
    ).resolves.toEqual({
      code: 1,
      output: expect.stringContaining('DATABASE_ENDPOINT'),
    });
  });

  it('exits 1 when the database is unreachable', async () => {
    await expect(
      migrate(['--dir', dir, 'status'], {
        endpoint: 'mongodb://127.0.0.1:1/x?serverSelectionTimeoutMS=500',
      })
    ).resolves.toEqual({
      code: 1,
      output: expect.stringContaining('ECONNREFUSED'),
    });
  });
});

describe('migrate manifest', { timeout: RUN_TIMEOUT_MS }, () => {
  it('writes the checksums of the sources, without a database', async () => {
    await fixture(ID);
    await fs.writeFile(path.join(dir, 'README.md'), 'not a migration');
    const out = path.join(root, 'out');
    await fs.mkdir(out);

    await expect(
      migrate(['manifest', dir, out], { endpoint: '' })
    ).resolves.toEqual({ code: 0, output: '' });

    const manifest = JSON.parse(
      await fs.readFile(path.join(out, 'manifest.json'), 'utf8')
    );
    expect(manifest).toEqual({
      [ID]: await checksumFolder(path.join(dir, ID)),
    });
  });
});

describe('usage errors', { timeout: RUN_TIMEOUT_MS }, () => {
  it.each([
    [[]],
    [['rolback']],
    [['up', 'down']],
    [['up', '--yes']],
    [['down', '--force']],
  ])('rejects the arguments --dir <dir> %j', async (args) => {
    await expect(migrate(['--dir', dir, ...args])).resolves.toEqual({
      code: 1,
      output: expect.stringContaining('Usage:'),
    });

    expect(await database.db.listCollections().toArray()).toEqual([]);
  });

  it.each([
    ['no --dir', () => ['up']],
    ['a missing --dir', () => ['--dir', path.join(root, 'missing'), 'up']],
    ['a file as --dir', () => ['--dir', path.join(root, 'package.json'), 'up']],
    ['manifest without folders', () => ['manifest']],
    ['manifest without an output folder', () => ['manifest', dir]],
    ['manifest with --dir', () => ['--dir', dir, 'manifest', dir, dir]],
  ])('rejects %s', async (_, args) => {
    await expect(migrate(args())).resolves.toEqual({
      code: 1,
      output: expect.stringContaining('Usage:'),
    });

    expect(await database.db.listCollections().toArray()).toEqual([]);
  });
});
