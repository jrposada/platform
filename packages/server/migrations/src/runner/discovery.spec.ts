import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checksumFolder } from './checksum.ts';
import { loadMigrations, MANIFEST_FILE } from './discovery.ts';

const VALID_MIGRATION =
  "export default { type: 'data', async up() {}, async down() {} };";

let dir: string;

// A new directory per test: imports are cached by URL.
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'discovery-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true });
});

async function writeMigration(
  id: string,
  { file = 'index.ts', source = VALID_MIGRATION } = {}
) {
  await fs.mkdir(path.join(dir, id));
  await fs.writeFile(path.join(dir, id, file), source);
}

describe('loadMigrations', () => {
  it('loads migrations sorted by id', async () => {
    await writeMigration('20270102000000-b');
    await writeMigration('20270101000000-a');

    const migrations = await loadMigrations(dir);

    expect(migrations.map(({ id }) => id)).toEqual([
      '20270101000000-a',
      '20270102000000-b',
    ]);
    expect(migrations[0]?.migration.type).toBe('data');
    expect(migrations[0]?.checksum).toBe(
      await checksumFolder(path.join(dir, '20270101000000-a'))
    );
  });

  it.each([
    'add-plan',
    '20261227-add-plan',
    '20261327120000-add-plan',
    '20261227120000-Add_Plan',
    '20261227120000-',
  ])('rejects the malformed folder name %s', async (id) => {
    await writeMigration(id);

    await expect(loadMigrations(dir)).rejects.toThrow(`"${id}"`);
  });

  it('rejects a stray file', async () => {
    await fs.writeFile(
      path.join(dir, '20270101000000-foo.ts'),
      VALID_MIGRATION
    );

    await expect(loadMigrations(dir)).rejects.toThrow(
      '"20270101000000-foo.ts"'
    );
  });

  it('ignores dotfiles and the manifest', async () => {
    await fs.writeFile(path.join(dir, '.DS_Store'), '');
    await fs.writeFile(path.join(dir, MANIFEST_FILE), '{}');

    await expect(loadMigrations(dir)).resolves.toEqual([]);
  });

  it('rejects a folder without an index', async () => {
    await writeMigration('20270101000000-a', { file: 'plan.ts' });

    await expect(loadMigrations(dir)).rejects.toThrow(
      /20270101000000-a.*index/
    );
  });

  it.each([
    ['no default export', 'export const a = 1;'],
    ['an empty object', 'export default {};'],
    [
      'an unknown type',
      "export default { type: 'other', async up() {}, async down() {} };",
    ],
    ['no down', "export default { type: 'data', async up() {} };"],
  ])('rejects a migration with %s', async (_, source) => {
    await writeMigration('20270101000000-a', { source });

    await expect(loadMigrations(dir)).rejects.toThrow(
      /20270101000000-a.*default-export/
    );
  });

  it('takes the checksum of index.js from the manifest', async () => {
    await writeMigration('20270101000000-a', { file: 'index.js' });
    await fs.writeFile(
      path.join(dir, MANIFEST_FILE),
      JSON.stringify({ '20270101000000-a': 'from-manifest' })
    );

    const migrations = await loadMigrations(dir);

    expect(migrations[0]?.checksum).toBe('from-manifest');
  });

  it('rejects index.js without a manifest entry', async () => {
    await writeMigration('20270101000000-a', { file: 'index.js' });
    await fs.writeFile(path.join(dir, MANIFEST_FILE), '{}');

    await expect(loadMigrations(dir)).rejects.toThrow(
      /20270101000000-a.*manifest/
    );
  });

  it('rejects index.js without a manifest', async () => {
    await writeMigration('20270101000000-a', { file: 'index.js' });

    await expect(loadMigrations(dir)).rejects.toThrow(
      /20270101000000-a.*manifest/
    );
  });
});
