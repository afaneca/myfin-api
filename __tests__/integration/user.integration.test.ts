import { once } from 'node:events';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import APIError, { UserErrorCodes } from '../../src/errorHandling/apiError.js';
import { i18n } from '../../src/middlewares/i18n.js';
import AccountService from '../../src/services/accountService.js';
import EmailService from '../../src/services/emailService.js';
import McpAuthService from '../../src/services/mcpAuthService.js';
import StatsService from '../../src/services/statsService.js';
import UserService from '../../src/services/userService.js';
import Logger from '../../src/utils/Logger.js';
import BackupManager from '../../src/utils/backupManager.js';
import DemoAccountScheduler from '../../src/utils/demoAccountScheduler.js';
import DemoDataManager from '../../src/utils/demoDataManager.js';
import SessionManager from '../../src/utils/sessionManager.js';
import userBackupMock from './mock/user-backup.mock.json';
import userBackupHugeVersionMock from './mock/user-backup_999999_major_version.mock.json';
import { expectThrowErrorCode, expectThrowErrorRationale } from './utils/testUtils.js';

describe('User tests', () => {
  let user: { user_id: bigint; username: string };

  const setDemoFlag = async (userId: bigint, isDemo: boolean) => {
    await prisma.$executeRaw`
      UPDATE users
      SET is_demo = ${isDemo}
      WHERE user_id = ${userId}
    `;
  };

  beforeEach(async () => {
    user = await UserService.createUser({
      username: 'demo',
      password: '123',
      email: 'demo@afaneca.com',
    });
  });

  describe('auth', () => {
    test('Login should be successful when given correct credentials', async () => {
      const result = await UserService.attemptLogin('demo', '123', false);
      expect(result).toHaveProperty('username');
      expect(result.username).toBe('demo');
      expect(result.is_demo).toBe(false);
    });

    const withTestServer = async (run: (baseUrl: string) => Promise<void>) => {
      const app = (await import('../../src/app.js')).default;
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server port');
        await run(`http://127.0.0.1:${address.port}`);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    };

    const getAccountsStatus = async (baseUrl: string, headers: Record<string, string>) => {
      const response = await fetch(`${baseUrl}/accounts`, { headers });
      await response.text();
      return response.status;
    };

    test.each([false, true])(
      'Mobile login only returns the mobile token, with an existing web session: %s',
      async (hasWebSession) => {
        const webSession = hasWebSession
          ? await UserService.attemptLogin(user.username, '123', false)
          : null;
        const logEvent = vi.spyOn(Logger, 'addStringifiedLog');
        try {
          await withTestServer(async (baseUrl) => {
            const credentials = JSON.stringify({ username: user.username, password: '123' });

            const login = await fetch(`${baseUrl}/auth`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', mobile: 'true' },
              body: credentials,
            });
            expect(login.status).toBe(200);
            const session = await login.json();
            expect(session.sessionkey).toBeNull();
            expect(session.sessionkey_mobile).toEqual(expect.any(String));

            expect(
              await getAccountsStatus(baseUrl, {
                authusername: user.username,
                sessionkey: session.sessionkey_mobile,
                mobile: 'true',
              })
            ).toBe(200);

            if (webSession) {
              // The web session keeps working for web requests
              expect(
                await getAccountsStatus(baseUrl, {
                  authusername: user.username,
                  sessionkey: webSession.sessionkey as string,
                })
              ).toBe(200);
            }

            const webLogin = await fetch(`${baseUrl}/auth`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: credentials,
            });
            expect(webLogin.status).toBe(200);
            const newWebSession = await webLogin.json();
            expect(newWebSession.sessionkey).toEqual(expect.any(String));
            expect(newWebSession.sessionkey_mobile).toBeNull();

            // A web login doesn't invalidate the mobile session
            expect(
              await getAccountsStatus(baseUrl, {
                authusername: user.username,
                sessionkey: session.sessionkey_mobile,
                mobile: 'true',
              })
            ).toBe(200);

            const invalidLogin = await fetch(`${baseUrl}/auth`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ password: 'synthetic-password' }),
            });
            expect(invalidLogin.ok).toBe(false);
            await invalidLogin.text();
          });
          expect(logEvent.mock.calls).toEqual([
            [{ event: 'login_succeeded', sessionType: 'mobile' }],
            [{ event: 'login_succeeded', sessionType: 'web' }],
            [{ event: 'login_failed', sessionType: 'web' }],
          ]);
        } finally {
          logEvent.mockRestore();
        }
      }
    );

    test('Session tokens are only accepted for their own session type', async () => {
      const webSession = await UserService.attemptLogin(user.username, '123', false);
      const mobileSession = await UserService.attemptLogin(user.username, '123', true);
      const webToken = webSession.sessionkey as string;
      const mobileToken = mobileSession.sessionkey_mobile as string;

      await withTestServer(async (baseUrl) => {
        // Web token sent as a mobile request (how Android 2.4.1 and older authenticate)
        expect(
          await getAccountsStatus(baseUrl, {
            authusername: user.username,
            sessionkey: webToken,
            mobile: 'true',
          })
        ).toBe(401);
        // Mobile token sent as a web request
        expect(
          await getAccountsStatus(baseUrl, { authusername: user.username, sessionkey: mobileToken })
        ).toBe(401);
        expect(
          await getAccountsStatus(baseUrl, {
            authusername: user.username,
            sessionkey: mobileToken,
            mobile: 'false',
          })
        ).toBe(401);
        // Missing session key
        expect(await getAccountsStatus(baseUrl, { authusername: user.username })).toBe(401);
        // Unknown or missing username
        expect(
          await getAccountsStatus(baseUrl, { authusername: 'nobody', sessionkey: webToken })
        ).toBe(401);
        expect(await getAccountsStatus(baseUrl, { sessionkey: webToken })).toBe(401);
        expect(
          await getAccountsStatus(baseUrl, { authusername: user.username, mobile: 'true' })
        ).toBe(401);

        expect(
          await getAccountsStatus(baseUrl, { authusername: user.username, sessionkey: webToken })
        ).toBe(200);
        expect(
          await getAccountsStatus(baseUrl, {
            authusername: user.username,
            sessionkey: mobileToken,
            mobile: 'true',
          })
        ).toBe(200);
      });
    });

    test('Mobile sessions are validated against the mobile trust limit', async () => {
      const mobileSession = await UserService.attemptLogin(user.username, '123', true);
      const mobileToken = mobileSession.sessionkey_mobile as string;
      const mobileHeaders = {
        authusername: user.username,
        sessionkey: mobileToken,
        mobile: 'true',
      };

      await withTestServer(async (baseUrl) => {
        // An expired web trust limit doesn't affect the mobile session
        await prisma.users.update({ where: { user_id: user.user_id }, data: { trustlimit: 0 } });
        expect(await getAccountsStatus(baseUrl, mobileHeaders)).toBe(200);

        await prisma.users.update({
          where: { user_id: user.user_id },
          data: { trustlimit: 2_000_000_000, trustlimit_mobile: 0 },
        });
        expect(await getAccountsStatus(baseUrl, mobileHeaders)).toBe(401);
      });
    });

    test('Login should be unsuccessful when given incorrect credentials', async () => {
      await expectThrowErrorCode(() => UserService.attemptLogin('demo', '1234', false), 401);
    });

    test('Login should expose demo account flag', async () => {
      await setDemoFlag(user.user_id, true);

      const result = await UserService.attemptLogin('demo', '123', false);
      expect(result.is_demo).toBe(true);
    });

    test('Announcement settings are updated only for the authenticated user', async () => {
      const otherUser = await UserService.createUser({
        username: 'other',
        password: '123',
        email: 'other@afaneca.com',
      });
      const session = await UserService.attemptLogin(user.username, '123', false);
      expect(session.last_seen_announcement_id).toBeNull();
      expect(session.show_announcements_on_login).toBe(true);

      await withTestServer(async (baseUrl) => {
        const update = async (body: unknown, sessionkey = session.sessionkey as string) => {
          const response = await fetch(`${baseUrl}/users/announcements`, {
            method: 'PUT',
            headers: {
              authusername: user.username,
              sessionkey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          });
          const responseBody = await response.text();
          return { status: response.status, body: response.ok ? JSON.parse(responseBody) : null };
        };

        expect(await update({ last_seen_announcement_id: 2 })).toEqual({
          status: 200,
          body: { last_seen_announcement_id: 2, show_announcements_on_login: true },
        });
        // Fields left out keep their value
        expect(await update({ show_announcements_on_login: false })).toEqual({
          status: 200,
          body: { last_seen_announcement_id: 2, show_announcements_on_login: false },
        });

        for (const invalidBody of [
          {},
          { last_seen_announcement_id: -1 },
          { last_seen_announcement_id: 1.5 },
          { last_seen_announcement_id: null },
          { show_announcements_on_login: 'maybe' },
        ]) {
          expect((await update(invalidBody)).body, JSON.stringify(invalidBody)).toBeNull();
        }
        expect((await update({ last_seen_announcement_id: 3 }, 'invalid')).status).toBe(401);
      });

      const newSession = await UserService.attemptLogin(user.username, '123', false);
      expect(newSession.last_seen_announcement_id).toBe(2);
      expect(newSession.show_announcements_on_login).toBe(false);

      const otherSession = await UserService.attemptLogin(otherUser.username, '123', false);
      expect(otherSession.last_seen_announcement_id).toBeNull();
      expect(otherSession.show_announcements_on_login).toBe(true);
    });

    test('Password change should be blocked for demo accounts', async () => {
      await setDemoFlag(user.user_id, true);

      await expectThrowErrorRationale(
        () => UserService.changeUserPassword(user.user_id, '123', '456'),
        403,
        UserErrorCodes.DemoPasswordChangeNotAllowed
      );
    });

    test('Spaces around a new password are ignored, as at login', async () => {
      const session = await UserService.attemptLogin('demo', '123', false);
      await withTestServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}/users/changePW`, {
          method: 'PUT',
          headers: {
            authusername: 'demo',
            sessionkey: session.sessionkey as string,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ current_password: ' 123 ', new_password: ' 456 ' }),
        });
        await response.text();
        expect(response.status).toBe(200);

        const login = await fetch(`${baseUrl}/auth`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'demo', password: ' 456 ' }),
        });
        await login.text();
        expect(login.status).toBe(200);
      });
      await UserService.attemptLogin('demo', '456', false);
    });

    test('A restore upload is refused before it is read when the session is not valid', async () => {
      const session = await UserService.attemptLogin('demo', '123', false);
      await withTestServer(async (baseUrl) => {
        const upload = async (sessionkey: string) => {
          const response = await fetch(`${baseUrl}/user/restore`, {
            method: 'PUT',
            headers: { authusername: 'demo', sessionkey, 'Content-Type': 'application/json' },
            body: '{"not json',
          });
          await response.text();
          return response.status;
        };

        // The body can't be parsed, so only a check that runs first gives 401
        expect(await upload('invalid')).toBe(401);
        expect(await upload(session.sessionkey as string)).not.toBe(401);
      });
    });

    test('Password recovery change should be blocked for demo accounts', async () => {
      await setDemoFlag(user.user_id, true);

      await expectThrowErrorRationale(
        // @ts-ignore
        () => UserService.setNewPassword('demo', '123456', '456'),
        403,
        UserErrorCodes.DemoPasswordChangeNotAllowed
      );
    });

    test('Password recovery OTP send should be blocked for demo accounts', async () => {
      await setDemoFlag(user.user_id, true);

      await expectThrowErrorRationale(
        () => UserService.sendOtpForRecovery('demo', i18n.t),
        403,
        UserErrorCodes.DemoPasswordChangeNotAllowed
      );
    });
  });

  test('Changing the password signs out web and mobile sessions', async () => {
    const isSessionValid = (sessionkey: string, mobile: boolean) =>
      SessionManager.checkIfSessionKeyIsValid(sessionkey, 'demo', false, mobile).catch(() => false);
    const web = await UserService.attemptLogin('demo', '123', false);
    const mobile = await UserService.attemptLogin('demo', '123', true);

    await UserService.changeUserPassword(user.user_id, '123', '456');

    expect(await isSessionValid(web.sessionkey as string, false)).toBe(false);
    expect(await isSessionValid(mobile.sessionkey_mobile as string, true)).toBe(false);
    await UserService.attemptLogin('demo', '456', true);
  });

  describe('password recovery', () => {
    const requestOtp = async (username = 'demo') => {
      const sendEmail = vi.spyOn(EmailService, 'sendEmail').mockResolvedValue(true);
      try {
        await UserService.sendOtpForRecovery(username, i18n.t);
        if (!sendEmail.mock.calls.length) return null;
        const otp = String(sendEmail.mock.calls[0][2]).match(/>(\d{6})</)?.[1];
        expect(otp).toBeDefined();
        return otp as string;
      } finally {
        sendEmail.mockRestore();
      }
    };

    const wrongOtpFor = (otp: string) => (otp === '000000' ? '111111' : '000000');

    const isSessionValid = (sessionkey: string, mobile: boolean) =>
      SessionManager.checkIfSessionKeyIsValid(sessionkey, 'demo', false, mobile).catch(() => false);

    test('A recovery code works only once', async () => {
      const otp = await requestOtp();
      await UserService.setNewPassword('demo', otp, 'new-password');

      await expectThrowErrorCode(() => UserService.setNewPassword('demo', otp, 'other'), 401);
      await UserService.attemptLogin('demo', 'new-password', false);
    });

    test('A recovery code stops working after too many wrong tries', async () => {
      const otp = await requestOtp();
      for (let i = 0; i < 5; i++) {
        await expectThrowErrorCode(
          () => UserService.setNewPassword('demo', wrongOtpFor(otp), 'new-password'),
          401
        );
      }

      await expectThrowErrorCode(
        () => UserService.setNewPassword('demo', otp, 'new-password'),
        401
      );
      await UserService.attemptLogin('demo', '123', false);
    });

    test('A recovery code still works after a few wrong tries', async () => {
      const otp = await requestOtp();
      for (let i = 0; i < 4; i++) {
        await expectThrowErrorCode(
          () => UserService.setNewPassword('demo', wrongOtpFor(otp), 'new-password'),
          401
        );
      }

      await UserService.setNewPassword('demo', otp, 'new-password');
      await UserService.attemptLogin('demo', 'new-password', false);
    });

    test('Unknown usernames get the same answers as known ones', async () => {
      const loginError = (username: string) =>
        UserService.attemptLogin(username, 'wrong', false).catch((e) => e);
      const known = await loginError('demo');
      const unknown = await loginError('nobody');
      expect(unknown).toBeInstanceOf(APIError);
      expect([unknown.code, unknown.message]).toEqual([known.code, known.message]);

      expect(await requestOtp('nobody')).toBeNull();

      await expectThrowErrorCode(
        () => UserService.setNewPassword('nobody', '123456', 'new-password'),
        401
      );
    });

    test('Resetting the password signs out web and mobile sessions', async () => {
      const web = await UserService.attemptLogin('demo', '123', false);
      const mobile = await UserService.attemptLogin('demo', '123', true);
      expect(await isSessionValid(web.sessionkey as string, false)).toBe(true);
      expect(await isSessionValid(mobile.sessionkey_mobile as string, true)).toBe(true);

      const otp = await requestOtp();
      await UserService.setNewPassword('demo', otp, 'new-password');

      expect(await isSessionValid(web.sessionkey as string, false)).toBe(false);
      expect(await isSessionValid(mobile.sessionkey_mobile as string, true)).toBe(false);
    });

    test('Resetting the password disconnects MCP apps', async () => {
      await McpAuthService.setMcpEnabled(user.user_id, true);
      const { token } = await McpAuthService.createManualToken(user.user_id, 'Agent', 'full');
      expect(await McpAuthService.verifyAccessToken(token)).not.toBeNull();

      const otp = await requestOtp();
      await UserService.setNewPassword('demo', otp, 'new-password');

      expect(await McpAuthService.verifyAccessToken(token)).toBeNull();
      expect(await prisma.mcp_grants.count({ where: { revoked_timestamp: null } })).toBe(0);
    });
  });

  describe('BackupManager', () => {
    test('Restore backup should correctly import all data', async () => {
      const initialCounters = await StatsService.getUserCounterStats(user.user_id);
      expect(initialCounters.nr_of_accounts).toBe(0);
      expect(initialCounters.nr_of_budgets).toBe(0);
      expect(initialCounters.nr_of_categories).toBe(0);
      expect(initialCounters.nr_of_entities).toBe(0);
      expect(initialCounters.nr_of_categories).toBe(0);
      expect(initialCounters.nr_of_rules).toBe(0);
      expect(initialCounters.nr_of_tags).toBe(0);
      expect(initialCounters.nr_of_goals).toBe(0);
      expect(initialCounters.nr_of_trx).toBe(0n);

      // @ts-ignore
      await BackupManager.restoreBackup(user.user_id, userBackupMock);

      // Check all entities were added
      const finalCounters = await StatsService.getUserCounterStats(user.user_id);
      expect(finalCounters.nr_of_accounts).toBe(5);
      expect(finalCounters.nr_of_budgets).toBe(4);
      expect(finalCounters.nr_of_categories).toBe(10);
      expect(finalCounters.nr_of_entities).toBe(9);
      expect(finalCounters.nr_of_categories).toBe(10);
      expect(finalCounters.nr_of_rules).toBe(2);
      expect(finalCounters.nr_of_tags).toBe(2);
      expect(finalCounters.nr_of_goals).toBe(2);
      expect(finalCounters.nr_of_trx).toBe(17n);

      // Check account balances are correct
      const balances = (await AccountService.getAllAccountsForUserWithAmounts(user.user_id)) as {
        name: string;
        balance: number;
      }[];
      expect(balances.find((a) => a.name === 'HQ Mutual').balance).toBeCloseTo(-299465.4);
      expect(balances.find((a) => a.name === 'BBank - Current').balance).toBeCloseTo(8261.76);
      expect(balances.find((a) => a.name === 'BBank - Savings').balance).toBeCloseTo(2500.0);
      expect(balances.find((a) => a.name === 'XYZ Capital').balance).toBeCloseTo(0.0);
      expect(balances.find((a) => a.name === 'SAFU Credit').balance).toBeCloseTo(-911.79);
    });

    test('Backup and restore endpoints preserve transaction tags and accept older backups', async () => {
      const app = (await import('../../src/app.js')).default;
      const server = app.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server port');
        const baseUrl = `http://127.0.0.1:${address.port}/user`;

        const restore = async (username: string, backup: string) => {
          const session = await UserService.attemptLogin(username, '123', false);
          const response = await fetch(`${baseUrl}/restore`, {
            method: 'PUT',
            headers: {
              authusername: session.username,
              sessionkey: session.sessionkey,
              'Content-Type': 'application/json',
            },
            body: backup,
          });
          expect(response.status, await response.text()).toBe(200);
        };

        await restore(user.username, JSON.stringify(userBackupMock));
        const [tag] = await prisma.tags.findMany({ where: { users_user_id: user.user_id } });
        const trxs = await prisma.transactions.findMany({
          where: {
            accounts_transactions_accounts_account_from_idToaccounts: {
              users_user_id: user.user_id,
            },
          },
          take: 3,
        });
        await prisma.transaction_has_tags.createMany({
          data: trxs.map((trx) => ({
            transactions_transaction_id: trx.transaction_id,
            tags_tag_id: tag.tag_id,
          })),
        });

        const sourceSession = await UserService.attemptLogin(user.username, '123', false);
        const download = await fetch(`${baseUrl}/backup`, {
          headers: { authusername: sourceSession.username, sessionkey: sourceSession.sessionkey },
        });
        const backup = await download.text();
        expect(download.status, backup).toBe(200);

        const other = await UserService.createUser({
          username: 'other',
          password: '123',
          email: 'other@afaneca.com',
        });
        await restore(other.username, backup);

        const restoredLinks = await prisma.transaction_has_tags.findMany({
          where: { tags: { users_user_id: other.user_id } },
          include: { tags: true, transactions: true },
        });
        expect(restoredLinks.map((link) => link.transactions.description).sort()).toEqual(
          trxs.map((trx) => trx.description).sort()
        );
        expect(restoredLinks.every((link) => link.tags.name === tag.name)).toBe(true);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
    });

    test('If backup file is from different major version, an error should be thrown', async () => {
      // @ts-ignore
      await expectThrowErrorCode(
        () => BackupManager.restoreBackup(user.user_id, userBackupHugeVersionMock),
        406
      );
    });
  });

  describe('DemoDataManager', () => {
    test('Create mock data should correctly set all data', async () => {
      const initialCounters = await StatsService.getUserCounterStats(user.user_id);
      expect(initialCounters.nr_of_accounts).toBe(0);
      expect(initialCounters.nr_of_budgets).toBe(0);
      expect(initialCounters.nr_of_categories).toBe(0);
      expect(initialCounters.nr_of_entities).toBe(0);
      expect(initialCounters.nr_of_categories).toBe(0);
      expect(initialCounters.nr_of_rules).toBe(0);
      expect(initialCounters.nr_of_tags).toBe(0);
      expect(initialCounters.nr_of_goals).toBe(0);
      expect(initialCounters.nr_of_trx).toBe(0n);

      // @ts-ignore
      await DemoDataManager.createMockData(user.user_id);

      // Check all entities were added
      const finalCounters = await StatsService.getUserCounterStats(user.user_id);
      expect(finalCounters.nr_of_accounts).toBe(5);
      expect(finalCounters.nr_of_budgets).toBe(4);
      expect(finalCounters.nr_of_categories).toBe(10);
      expect(finalCounters.nr_of_entities).toBe(9);
      expect(finalCounters.nr_of_categories).toBe(10);
      expect(finalCounters.nr_of_rules).toBe(2);
      expect(finalCounters.nr_of_tags).toBe(0);
      expect(finalCounters.nr_of_goals).toBe(1);
      expect(finalCounters.nr_of_trx).toBe(17n);

      // Check account balances are correct
      const balances = (await AccountService.getAllAccountsForUserWithAmounts(user.user_id)) as {
        name: string;
        balance: number;
      }[];
      expect(balances.find((a) => a.name === 'HQ Mutual').balance).toBeCloseTo(-299465.4);
      expect(balances.find((a) => a.name === 'BBank - Current').balance).toBeCloseTo(8261.76);
      expect(balances.find((a) => a.name === 'BBank - Savings').balance).toBeCloseTo(2500.0);
      expect(balances.find((a) => a.name === 'XYZ Capital').balance).toBeCloseTo(0.0);
      expect(balances.find((a) => a.name === 'SAFU Credit').balance).toBeCloseTo(-911.79);
    });

    test('Scheduler should reset only demo accounts', async () => {
      await setDemoFlag(user.user_id, true);
      await DemoDataManager.createMockData(user.user_id);

      await prisma.entities.deleteMany({
        where: { users_user_id: user.user_id },
      });

      const secondUser = await UserService.createUser({
        username: 'regular-user',
        password: '123',
        email: 'regular@afaneca.com',
      });

      await prisma.entities.create({
        data: {
          users_user_id: secondUser.user_id,
          name: 'Regular User Entity',
        },
      });

      await DemoAccountScheduler.resetDemoAccounts();

      const demoUserStats = await StatsService.getUserCounterStats(user.user_id);
      const regularUserStats = await StatsService.getUserCounterStats(secondUser.user_id);

      expect(demoUserStats.nr_of_accounts).toBe(5);
      expect(demoUserStats.nr_of_entities).toBe(9);
      expect(demoUserStats.nr_of_trx).toBe(17n);
      expect(regularUserStats.nr_of_entities).toBe(1);
      expect(regularUserStats.nr_of_accounts).toBe(0);
    });
  });
});
