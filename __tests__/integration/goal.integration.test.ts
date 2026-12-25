import { once } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { GOAL_AUTO_COLOR_GRADIENTS } from '../../src/consts.js';
import UserService from '../../src/services/userService.js';

describe('Goal icon and colour', () => {
  let server: Server;
  let baseUrl: string;
  let headers: Record<string, string>;

  beforeAll(async () => {
    const app = (await import('../../src/app.js')).default;
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server port');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  const login = async (username: string) => {
    const session = await UserService.attemptLogin(username, '123', false);
    return {
      authusername: session.username,
      sessionkey: session.sessionkey,
      'Content-Type': 'application/json',
    };
  };

  beforeEach(async () => {
    await UserService.createUser({ username: 'demo', password: '123', email: 'demo@afaneca.com' });
    headers = await login('demo');
  });

  const request = async (method: string, path: string, body?: unknown, as = headers) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: as,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, text, json: () => JSON.parse(text) };
  };

  const goalBody = (extra: Record<string, unknown> = {}) => ({
    name: 'Japan trip',
    priority: 1,
    amount: 4500,
    funding_accounts: [],
    ...extra,
  });

  const listGoals = async (as = headers) => {
    const response = await request('GET', '/goals/', undefined, as);
    expect(response.status, response.text).toBe(200);
    return response.json().goals as Array<{
      goal_id: number;
      name: string;
      icon_key: string;
      color_gradient: string;
    }>;
  };

  test('saves the chosen icon and colour', async () => {
    const created = await request(
      'POST',
      '/goals/',
      goalBody({ icon_key: 'travel', color_gradient: 'teal-color' })
    );
    expect(created.status, created.text).toBe(200);

    const [goal] = await listGoals();
    expect(goal).toMatchObject({ icon_key: 'travel', color_gradient: 'teal-color' });
  });

  test('gives a goal with no icon or colour the target icon and a colour from its id', async () => {
    await request('POST', '/goals/', goalBody());

    const [goal] = await listGoals();
    expect(goal.icon_key).toBe('goal');
    expect(goal.color_gradient).toBe(
      GOAL_AUTO_COLOR_GRADIENTS[goal.goal_id % GOAL_AUTO_COLOR_GRADIENTS.length]
    );
  });

  test('an update without the fields keeps them, and null resets them', async () => {
    await request('POST', '/goals/', goalBody({ icon_key: 'home', color_gradient: 'red-color' }));
    const [goal] = await listGoals();

    const olderClient = await request('PUT', `/goals/${goal.goal_id}`, goalBody({ amount: 5000 }));
    expect(olderClient.status, olderClient.text).toBe(200);
    expect((await listGoals())[0]).toMatchObject({ icon_key: 'home', color_gradient: 'red-color' });

    await request(
      'PUT',
      `/goals/${goal.goal_id}`,
      goalBody({ icon_key: null, color_gradient: null })
    );
    const [reset] = await listGoals();
    expect(reset.icon_key).toBe('goal');
    expect(reset.color_gradient).toBe(
      GOAL_AUTO_COLOR_GRADIENTS[goal.goal_id % GOAL_AUTO_COLOR_GRADIENTS.length]
    );
  });

  test('rejects an unknown icon or colour', async () => {
    const badIcon = await request('POST', '/goals/', goalBody({ icon_key: 'rocket' }));
    expect(badIcon.status).not.toBe(200);
    const badColour = await request('POST', '/goals/', goalBody({ color_gradient: '#ff0000' }));
    expect(badColour.status).not.toBe(200);
    expect(await listGoals()).toHaveLength(0);
  });

  test('backup and restore keep the icon and colour', async () => {
    await request(
      'POST',
      '/goals/',
      goalBody({ icon_key: 'travel', color_gradient: 'teal-color' })
    );
    await request('POST', '/goals/', goalBody({ name: 'No icon' }));

    const backup = await request('GET', '/user/backup');
    expect(backup.status, backup.text).toBe(200);

    await UserService.createUser({
      username: 'other',
      password: '123',
      email: 'other@afaneca.com',
    });
    const otherHeaders = await login('other');
    const restore = await request('PUT', '/user/restore', backup.json(), otherHeaders);
    expect(restore.status, restore.text).toBe(200);

    const restored = await prisma.goals.findMany({
      where: { users: { username: 'other' } },
      orderBy: { name: 'asc' },
    });
    expect(restored.map((g) => [g.name, g.icon_key, g.color_gradient])).toEqual([
      ['Japan trip', 'travel', 'teal-color'],
      ['No icon', null, null],
    ]);
  });
});
