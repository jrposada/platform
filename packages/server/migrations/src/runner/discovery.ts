import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { Migration } from '../migration.ts';
import { checksumFolder } from './checksum.ts';

export type LoadedMigration = {
  id: string;
  checksum: string;
  migration: Migration;
};

/** Source checksums by migration id: compiled files differ from their source. */
export const MANIFEST_FILE = 'manifest.json';

const ID_PATTERN =
  /^\d{4}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([01]\d|2[0-3])[0-5]\d[0-5]\d-[a-z0-9]+(-[a-z0-9]+)*$/;

function isMigration(value: unknown): value is Migration {
  if (typeof value !== 'object' || value === null) return false;
  const { type, up, down } = value as Record<string, unknown>;
  return (
    (type === 'data' || type === 'schema') &&
    typeof up === 'function' &&
    typeof down === 'function'
  );
}

async function readManifest(
  dir: string
): Promise<Partial<Record<string, string>>> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, MANIFEST_FILE), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

async function loadMigration(
  dir: string,
  id: string,
  manifest: Partial<Record<string, string>>
): Promise<LoadedMigration> {
  const folder = path.join(dir, id);
  const files = await fs.readdir(folder);
  const index = ['index.ts', 'index.js'].find((file) => files.includes(file));
  if (!index) {
    throw new Error(`Migration ${id} has no index.ts or index.js.`);
  }

  const checksum =
    index === 'index.ts' ? await checksumFolder(folder) : manifest[id];
  if (!checksum) {
    throw new Error(
      `Migration ${id} has no checksum in ${MANIFEST_FILE}: run the build again.`
    );
  }

  const module = await import(pathToFileURL(path.join(folder, index)).href);
  if (!isMigration(module.default)) {
    throw new Error(
      `Migration ${id} must default-export a migration: use defineMigration.`
    );
  }
  return { id, checksum, migration: module.default };
}

/** Loads every migration in `dir`, from source or from the build, in order. */
export async function loadMigrations(dir: string): Promise<LoadedMigration[]> {
  const entries = (await fs.readdir(dir, { withFileTypes: true })).filter(
    ({ name }) => !name.startsWith('.') && name !== MANIFEST_FILE
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) {
      throw new Error(
        `"${entry.name}" is not a migration: expected a folder named <YYYYMMDDHHmmss>-<kebab-name>.`
      );
    }
  }

  const manifest = await readManifest(dir);
  const migrations: LoadedMigration[] = [];
  for (const id of entries.map(({ name }) => name).sort()) {
    migrations.push(await loadMigration(dir, id, manifest));
  }
  return migrations;
}
