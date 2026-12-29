import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function isPartOfMigration(relativePath: string): boolean {
  return (
    !relativePath.endsWith('.spec.ts') &&
    !relativePath.split('/').some((segment) => segment.startsWith('.'))
  );
}

/** SHA-256 over a migration's source files, without specs and dotfiles. */
export async function checksumFolder(dir: string): Promise<string> {
  const entries = await fs.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path
        .relative(dir, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join('/')
    )
    .filter(isPartOfMigration)
    // By code unit: a locale's order can differ between machines.
    .sort();

  const hash = createHash('sha256');
  for (const file of files) {
    const content = await fs.readFile(path.join(dir, file));
    // With the length, content can't move between files unnoticed.
    hash.update(`${file}\0${content.length}\0`).update(content);
  }
  return hash.digest('hex');
}
