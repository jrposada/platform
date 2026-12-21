import { createServer as createNetServer } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { Lifecycle, ServerOptions } from './server.ts';
import { createServer } from './server.ts';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on('error', reject);
    probe.listen(0, () => {
      const address = probe.address();
      probe.close(() => {
        if (address && typeof address === 'object') {
          resolve(address.port);
        } else {
          reject(new Error('No port assigned'));
        }
      });
    });
  });
}

describe('GET /health', () => {
  let server: Lifecycle | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  async function getHealth(
    options: Omit<ServerOptions, 'setup'>
  ): Promise<Response> {
    const port = await freePort();
    process.env.PORT = String(port);
    server = createServer({ setup() {}, ...options });
    await server.start();
    return fetch(`http://localhost:${port}/health`);
  }

  it('returns the status and version when given a version', async () => {
    const res = await getHealth({ version: '9.9.9' });

    expect(res.status).toBe(200);
    expect(await res.json()).toStrictEqual({ status: 'ok', version: '9.9.9' });
  });

  it('returns exactly {"status":"ok"} without a version', async () => {
    const res = await getHealth({});

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"status":"ok"}');
  });
});
