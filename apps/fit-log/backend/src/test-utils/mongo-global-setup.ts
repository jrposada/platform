import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string;
  }
}

/** One replica set for the whole run: transactions need one. */
export default async function setup(project: TestProject) {
  const replicaSet = await MongoMemoryReplSet.create({
    // The major that production runs (infra/docker-compose.prod.yml).
    binary: { version: '9.0.4' },
    replSet: {
      count: 1,
      // For fail points, which simulate connection failures.
      args: ['--setParameter', 'enableTestCommands=1'],
    },
  });
  project.provide('mongoUri', replicaSet.getUri());

  return async () => {
    await replicaSet.stop();
  };
}
