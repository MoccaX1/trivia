import assert from 'node:assert/strict';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import { createServer } from '../src/transport/server.js';

test('diagnostic echo is opt-in and restricted to development and test', async () => {
  for (const [environment, flag, enabled] of [
    ['test', '0', false],
    ['production', '1', false],
    ['test', '1', true],
  ] as const) {
    process.env.NODE_ENV = environment;
    process.env.TRIVIA_DEV_BACKENDS = flag;
    const server = createServer();
    const response = await server.inject('/version');
    assert.equal(response.statusCode, enabled ? 200 : 404);
    if (enabled) {
      assert.equal(response.headers['cache-control'], 'no-store');
      const info = response.json();
      assert.equal(typeof info.version, 'string');
      assert.equal(info.buildId, null);
      assert.equal(info.builtAt, null);
    }
    const origin = await server.listen({ port: 0, host: '127.0.0.1' });
    const socket = io(origin + '/diagnostics', {
      path: '/diag/socket.io',
      autoConnect: false,
      reconnection: false,
      timeout: 1000,
    });
    try {
      const connected = new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
      });
      socket.connect();
      if (!enabled) {
        await assert.rejects(connected);
        continue;
      }
      await connected;
      const echo = { requestId: 'example-id', payload: 'hello' };
      assert.deepEqual(await socket.timeout(1000).emitWithAck('diag:echo', echo), echo);
      await assert.rejects(
        socket.timeout(100).emitWithAck('diag:echo', {
          ...echo,
          payload: 'x'.repeat(65),
        }),
      );
    } finally {
      socket.disconnect();
      await server.close();
    }
  }
});
