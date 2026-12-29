import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { createDatabase } from '@jrposada/server-database/database';
import Logger from '@jrposada/server-logger/logger';
import mongoose from 'mongoose';

import { writeManifest } from './manifest.ts';
import { loadMigrations } from './runner/discovery.ts';
import type { MigrationStatus, Runner } from './runner/runner.ts';
import { createRunner } from './runner/runner.ts';

const USAGE = `Usage: migrate --dir <path> <command>
       migrate manifest <sourceDir> <outDir>

  up                 Apply all pending migrations, as one batch
  down [--yes]       Revert the last applied migration
  rollback [--yes]   Revert the last batch, newest first
  status             List every migration and its state
  manifest           Write the checksums of <sourceDir>'s migrations to <outDir>

--dir is the folder of migrations, relative to the working directory.
Without --yes, down and rollback only print what they would revert.`;

const COMMANDS = ['up', 'down', 'rollback', 'status'] as const;

type Command =
  | { name: (typeof COMMANDS)[number]; dir: string; yes: boolean }
  | { name: 'manifest'; sourceDir: string; outDir: string };

class UsageError extends Error {}

async function isReadableDirectory(dir: string): Promise<boolean> {
  try {
    await fs.access(dir, fs.constants.R_OK);
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function parseCommand(args: string[]): Promise<Command> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        dir: { type: 'string' },
        yes: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { positionals, values } = parsed;

  if (positionals[0] === 'manifest') {
    const [, sourceDir, outDir, ...rest] = positionals;
    if (!sourceDir || !outDir || rest.length > 0) {
      throw new UsageError('manifest takes a source and an output folder.');
    }
    if (values.dir !== undefined || values.yes) {
      throw new UsageError('manifest takes no --dir or --yes.');
    }
    return { name: 'manifest', sourceDir, outDir };
  }

  const name = COMMANDS.find((command) => command === positionals[0]);
  if (!name || positionals.length > 1) {
    throw new UsageError('Expected one command.');
  }
  if (values.yes && name !== 'down' && name !== 'rollback') {
    throw new UsageError(`${name} takes no --yes.`);
  }
  if (values.dir === undefined) {
    throw new UsageError('Expected --dir, the folder of migrations.');
  }
  const dir = path.resolve(values.dir);
  if (!(await isReadableDirectory(dir))) {
    throw new UsageError(`--dir ${values.dir} is not a readable folder.`);
  }
  return { name, dir, yes: values.yes };
}

function formatStatus(status: MigrationStatus): string {
  return [
    status.id,
    status.type.padEnd('schema'.length),
    status.state.padEnd('reverting'.length),
    status.batch !== undefined && `batch ${status.batch}`,
    status.appliedAt?.toISOString(),
    status.changed && 'changed',
    status.unknown && 'not on disk',
  ]
    .filter(Boolean)
    .join('  ');
}

/** Returns the exit code. */
async function runCommand(
  runner: Runner,
  name: (typeof COMMANDS)[number],
  yes: boolean
): Promise<number> {
  switch (name) {
    case 'up':
      await runner.up();
      return 0;
    case 'down':
    case 'rollback': {
      const { confirmed } = await runner[name]({ yes });
      return confirmed ? 0 : 1;
    }
    case 'status':
      for (const status of await runner.status()) {
        console.log(formatStatus(status));
      }
      return 0;
  }
}

async function main(): Promise<number> {
  let command: Command;
  try {
    command = await parseCommand(process.argv.slice(2));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n\n${USAGE}`);
    return 1;
  }

  if (command.name === 'manifest') {
    await writeManifest(command.sourceDir, command.outDir);
    return 0;
  }

  const migrations = await loadMigrations(command.dir);
  const database = createDatabase();
  try {
    await database.start();
    const runner = createRunner({
      client: mongoose.connection.getClient(),
      migrations,
      log: Logger,
    });
    return await runCommand(runner, command.name, command.yes);
  } finally {
    await database.stop();
  }
}

// Explicit exits: a schema migration that lost its lock may still be running.
main()
  .then((code) => process.exit(code))
  .catch((error) => {
    Logger.error('Migration command failed:', error);
    process.exit(1);
  });
