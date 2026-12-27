import path from 'node:path';
import { parseArgs } from 'node:util';

import { createDatabase } from '@jrposada/server-database/database';
import Logger from '@jrposada/server-logger/logger';
import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { loadMigrations } from './migrations/runner/discovery.ts';
import type { MigrationStatus, Runner } from './migrations/runner/runner.ts';
import { createRunner } from './migrations/runner/runner.ts';

const USAGE = `Usage: migrate <command>

  up                 Apply all pending migrations, as one batch
  down [--yes]       Revert the last applied migration
  rollback [--yes]   Revert the last batch, newest first
  status             List every migration and its state

Without --yes, down and rollback only print what they would revert.`;

const COMMANDS = ['up', 'down', 'rollback', 'status'] as const;

type Command = { name: (typeof COMMANDS)[number]; yes: boolean };

function parseCommand(args: string[]): Command {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { yes: { type: 'boolean', default: false } },
  });
  const name = COMMANDS.find((command) => command === positionals[0]);
  if (!name || positionals.length > 1) {
    throw new Error('Expected one command.');
  }
  if (values.yes && name !== 'down' && name !== 'rollback') {
    throw new Error(`${name} takes no --yes.`);
  }
  return { name, yes: values.yes };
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
  { name, yes }: Command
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
    command = parseCommand(process.argv.slice(2));
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    return 1;
  }

  dotenv.config();

  const migrations = await loadMigrations(
    path.join(import.meta.dirname, 'migrations/files')
  );
  const database = createDatabase();
  try {
    await database.start();
    const runner = createRunner({
      client: mongoose.connection.getClient(),
      migrations,
      log: Logger,
    });
    return await runCommand(runner, command);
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
