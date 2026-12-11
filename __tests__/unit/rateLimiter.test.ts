import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { hourlyRateLimiter } from '../../src/middlewares/rateLimiter.js';

let server: ReturnType<ReturnType<typeof express>['listen']>;
let url: string;

beforeAll(async () => {
  const app = express();
  app.post('/limited', hourlyRateLimiter(2), (_req, res) => {
    res.json('ok');
  });
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/limited`;
});

afterAll(() => {
  server.close();
});

test('hourlyRateLimiter refuses requests past the limit with an OAuth-style error', async () => {
  expect((await fetch(url, { method: 'POST' })).status).toBe(200);
  expect((await fetch(url, { method: 'POST' })).status).toBe(200);
  const refused = await fetch(url, { method: 'POST' });
  expect(refused.status).toBe(429);
  expect((await refused.json()).error).toBe('temporarily_unavailable');
});
