import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { requestLogging } from '../../src/middleware/requestLogging';

// Uses the REAL pino logger + pino-http (nothing mocked). pino-http@11 bundles
// pino@10 and calls logger[stringifySym] on response finish, which the app's
// pino@9 logger does not have: the TypeError escaped from the 'finish' event,
// hit the uncaughtException handler and the API process exited after its first
// logged request. Any such throw fails this test as an unhandled error.
describe('requestLogging middleware with the real logger', () => {
  it('logs several finished responses without throwing', async () => {
    const app = express();
    app.use(requestLogging);
    app.get('/ping', (_req, res) => {
      res.json({ ok: true });
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`http://127.0.0.1:${port}/ping`);
        expect(res.status).toBe(200);
      }
      // the 'finish' listener runs after the body is flushed; give it a tick
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      await new Promise((r) => server.close(r));
    }
  });
});
