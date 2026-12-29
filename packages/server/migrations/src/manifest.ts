import fs from 'node:fs/promises';
import path from 'node:path';

import { checksumFolder } from './runner/checksum.ts';
import { MANIFEST_FILE } from './runner/discovery.ts';

/**
 * Writes the checksums of the migrations in `sourceDir` next to the compiled
 * ones in `outDir`: compiled files differ from their source.
 */
export async function writeManifest(
  sourceDir: string,
  outDir: string
): Promise<void> {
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
}
