import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checksumFolder } from './checksum.ts';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'checksum-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true });
});

/** Writes the files, in order, to a new folder and returns its checksum. */
async function checksumOf(files: [name: string, content: string][]) {
  const dir = await fs.mkdtemp(path.join(root, 'migration-'));
  for (const [name, content] of files) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return checksumFolder(dir);
}

describe('checksumFolder', () => {
  it('is stable across file creation order', async () => {
    const checksum = await checksumOf([
      ['index.ts', 'a'],
      ['plan.ts', 'b'],
    ]);

    expect(checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await checksumOf([
        ['plan.ts', 'b'],
        ['index.ts', 'a'],
      ])
    ).toBe(checksum);
  });

  it.each<[string, [string, string][]]>([
    [
      "a file's content changes",
      [
        ['a.ts', 'one!'],
        ['b.ts', 'two'],
      ],
    ],
    [
      'a file is renamed',
      [
        ['a.ts', 'one'],
        ['c.ts', 'two'],
      ],
    ],
    [
      'content moves between files',
      [
        ['a.ts', 'onet'],
        ['b.ts', 'wo'],
      ],
    ],
    [
      'a nested file is added',
      [
        ['a.ts', 'one'],
        ['b.ts', 'two'],
        ['nested/c.ts', ''],
      ],
    ],
  ])('changes when %s', async (_, files) => {
    const original = await checksumOf([
      ['a.ts', 'one'],
      ['b.ts', 'two'],
    ]);

    expect(await checksumOf(files)).not.toBe(original);
  });

  it('ignores specs and dotfiles', async () => {
    expect(
      await checksumOf([
        ['index.ts', 'a'],
        ['index.spec.ts', 'spec'],
        ['.DS_Store', 'junk'],
      ])
    ).toBe(await checksumOf([['index.ts', 'a']]));
  });
});
