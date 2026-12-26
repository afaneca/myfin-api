import { inspect } from 'node:util';
import joi from 'joi';
import { afterEach, describe, expect, test, vi } from 'vitest';
import APIError from '../../src/errorHandling/apiError.js';
import Logger from '../../src/utils/Logger.js';

describe('Logger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  test('masks passwords, codes and session keys in objects', () => {
    const masked = Logger.maskSensitiveValues({
      username: 'demo',
      password: 'secret-1',
      nested: { new_password1: 'secret-2', otp: '123456', sessionkey_mobile: 'secret-3' },
      list: [{ access_token: 'secret-4' }],
    });

    expect(masked).toEqual({
      username: 'demo',
      password: '***',
      nested: { new_password1: '***', otp: '***', sessionkey_mobile: '***' },
      list: [{ access_token: '***' }],
    });
  });

  test('masks values in JSON text', () => {
    expect(Logger.maskSensitiveValues('{"username":"demo","password":"se\\"cret"}')).toBe(
      '{"username":"demo","password":"***"}'
    );
  });

  test('masks the request body held by a validation error', async () => {
    const schema = joi.object({ password: joi.string().min(50), email: joi.string().email() });
    const error = await schema
      .validateAsync({ password: 'secret-1', email: 'not-an-email' }, { abortEarly: false })
      .catch((e) => e);

    const masked = Logger.maskSensitiveValues(error);
    const printed = `${inspect(masked, { depth: null })} ${JSON.stringify(masked)}`;
    expect(printed).not.toContain('secret-1');
    expect(printed).toContain('not-an-email');
    expect(printed).toContain('"email" must be a valid email');
  });

  test('keeps the message, code and stack of an API error', () => {
    const error = APIError.notAuthorized('Not allowed', 'rationale');

    const masked = Logger.maskSensitiveValues(error) as APIError;
    expect(masked).toBeInstanceOf(APIError);
    expect([masked.message, masked.code, masked.rationale, masked.stack]).toEqual([
      'Not allowed',
      401,
      'rationale',
      error.stack,
    ]);
  });

  test('prints masked values when logging is on', () => {
    vi.stubEnv('LOGGING', 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    Logger.addLog({ password: 'secret-1' });
    Logger.addStringifiedLog({ sessionkey: 'secret-2' });

    expect(log.mock.calls).toEqual([[{ password: '***' }], ['{"sessionkey":"***"}']]);
  });

  test('prints nothing when logging is off', () => {
    vi.stubEnv('LOGGING', 'false');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    Logger.addLog('message');
    Logger.addStringifiedLog({ a: 1 });

    expect(log).not.toHaveBeenCalled();
  });
});
