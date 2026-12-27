/**
 * Build step: node write-manifest.js <sourceDir> <outDir>
 *
 * Writes the checksums of the migrations in <sourceDir> next to the compiled
 * ones in <outDir>.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { checksumFolder } from './checksum.ts';
import { MANIFEST_FILE } from './discovery.ts';

const [sourceDir, outDir] = process.argv.slice(2);
if (!sourceDir || !outDir) {
  throw new Error('Usage: node write-manifest.js <sourceDir> <outDir>');
}

const manifest: Record<string, string> = {};
for (const entry of await fs.readdir(sourceDir, { withFileTypes: true })) {
  if (entry.isDirectory()) {
    manifest[entry.name] = await checksumFolder(
      path.join(sourceDir, entry.name)
    );
  }
}
await fs.writeFile(
  path.join(outDir, MANIFEST_FILE),
  `${JSON.stringify(manifest, null, 2)}\n`
);
