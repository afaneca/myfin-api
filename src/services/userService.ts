import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError, { UserErrorCodes } from '../errorHandling/apiError.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { Translator } from '../middlewares/i18n.js';
import * as cryptoUtils from '../utils/CryptoUtils.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import BackupManager, { type BackupData } from '../utils/backupManager.js';
import ConvertUtils from '../utils/convertUtils.js';
import DemoDataManager from '../utils/demoDataManager.js';
import SessionManager from '../utils/sessionManager.js';
import AccountService from './accountService.js';
import CategoryService from './categoryService.js';
import EmailService from './emailService.js';
import EntityService from './entityService.js';
import McpAuthService from './mcpAuthService.js';
import InvestAssetService from './investAssetService.js';
import InvestTransactionsService from './investTransactionsService.js';
import TagService from './tagService.js';
import TransactionService from './transactionService.js';

const User = prisma.users;

const MAX_OTP_FAILED_ATTEMPTS = 5;

interface CategoriesEntitiesTagsOutput {
  categories?: Array<{ category_id: bigint; name: string; type: string }>;
  entities?: Array<{ entity_id: bigint; name: string }>;
  tags?: Array<{ tag_id: bigint; name: string; description?: string }>;
}

type LoginUserRecord = {
  user_id: bigint;
  username: string;
  password: string;
  email: string;
  last_update_timestamp: bigint;
  currency: string;
  is_demo: boolean;
  annual_planning_enabled: boolean;
  last_seen_announcement_id: number | null;
  show_announcements_on_login: boolean;
};

type PasswordUserRecord = {
  user_id: bigint;
  username: string;
  password: string;
  is_demo: boolean;
};

type RecoveryUserRecord = {
  user_id: bigint;
  username: string;
  email: string;
  is_demo: boolean;
};

const normalizeDbBoolean = (value: boolean | number | bigint | null | undefined) => {
  return value === true || value === 1 || value === 1n;
};

let dummyPasswordHash: string | undefined;
const getDummyPasswordHash = () => {
  dummyPasswordHash ??= cryptoUtils.hashPassword(cryptoUtils.generateUuid());
  return dummyPasswordHash;
};

/**
 * Returns the user only if the password matches. Unknown usernames get the same error
 * as a wrong password.
 */
const getLoginUserRecordWithCredentials = async (
  username: string,
  password: string,
  dbClient = prisma
): Promise<LoginUserRecord> => {
  const users = await performDatabaseRequest(async (prismaTx) => {
    return prismaTx.$queryRaw<LoginUserRecord[]>`
      SELECT
        user_id,
        username,
        password,
        email,
        last_update_timestamp,
        currency,
        is_demo,
        annual_planning_enabled,
        last_seen_announcement_id,
        show_announcements_on_login
      FROM users
      WHERE username = ${username}
      LIMIT 1
    `;
  }, dbClient);

  if (!users.length) {
    // Same answer and timing as a wrong password
    cryptoUtils.verifyPassword(password, getDummyPasswordHash());
    throw APIError.notAuthorized('Wrong Credentials');
  }

  const user = {
    ...users[0],
    is_demo: normalizeDbBoolean(users[0].is_demo),
  };
  if (!cryptoUtils.verifyPassword(password, user.password)) {
    throw APIError.notAuthorized('Wrong Credentials');
  }
  return user;
};

const getPasswordUserRecordByUserId = async (
  userId: bigint,
  dbClient = prisma
): Promise<PasswordUserRecord> => {
  const users = await performDatabaseRequest(async (prismaTx) => {
    return prismaTx.$queryRaw<PasswordUserRecord[]>`
      SELECT user_id, username, password, is_demo
      FROM users
      WHERE user_id = ${userId}
      LIMIT 1
    `;
  }, dbClient);

  if (!users.length) {
    throw APIError.notAuthorized('User Not Found');
  }

  return {
    ...users[0],
    is_demo: normalizeDbBoolean(users[0].is_demo),
  };
};

const findRecoveryUserRecordByUsername = async (
  username: string,
  dbClient = prisma
): Promise<RecoveryUserRecord | null> => {
  const users = await performDatabaseRequest(async (prismaTx) => {
    return prismaTx.$queryRaw<RecoveryUserRecord[]>`
      SELECT user_id, username, email, is_demo
      FROM users
      WHERE username = ${username}
      LIMIT 1
    `;
  }, dbClient);

  if (!users.length) return null;

  return {
    ...users[0],
    is_demo: normalizeDbBoolean(users[0].is_demo),
  };
};

const userService = {
  getUserCount: async (dbClient = prisma) => {
    return performDatabaseRequest(async (prismaTx) => {
      return prismaTx.users.count();
    }, dbClient);
  },
  createUser: async (user: Prisma.usersCreateInput, dbClient = prisma) => {
    return performDatabaseRequest(async (prismaTx) => {
      // eslint-disable-next-line no-param-reassign
      user.password = cryptoUtils.hashPassword(user.password);
      return prismaTx.users.create({ data: user });
    }, dbClient);
  },
  attemptLogin: async (username: string, password: string, mobile: boolean, dbClient = prisma) => {
    const data = await getLoginUserRecordWithCredentials(username, password, dbClient);

    const userAccounts = await AccountService.getAccountsForUser(data.user_id, undefined, dbClient);
    const accounts = userAccounts.map((account) => ({
      ...account,
      balance: ConvertUtils.convertBigIntegerToFloat(account.current_balance ?? 0n),
    }));
    const { sessionkey } = await SessionManager.generateNewSessionKeyForUser(username, mobile);

    return {
      user_id: data.user_id,
      username: data.username,
      email: data.email,
      sessionkey: mobile ? null : sessionkey,
      sessionkey_mobile: mobile ? sessionkey : null,
      last_update_timestamp: data.last_update_timestamp,
      accounts,
      currency: data.currency,
      is_demo: data.is_demo,
      annual_planning_enabled: normalizeDbBoolean(data.annual_planning_enabled),
      last_seen_announcement_id: data.last_seen_announcement_id,
      show_announcements_on_login: normalizeDbBoolean(data.show_announcements_on_login),
    };
  },
  getUserIdFromUsername: async (username: string): Promise<bigint> => {
    const whereCondition = { username };
    const selectCondition: Prisma.usersSelect = {
      user_id: true,
    } satisfies Prisma.usersSelect;

    /* type UserPayload = Prisma.usersGetPayload<{select: typeof selectCondition}> */

    const user = await User.findUnique({
      where: whereCondition,
      select: selectCondition,
    });
    if (!user) throw APIError.notAuthorized();
    return user.user_id as bigint;
  },
  setupLastUpdateTimestamp: async (userId, timestamp, prismaClient = prisma) => {
    return prismaClient.users.update({
      where: { user_id: userId },
      data: { last_update_timestamp: timestamp },
    });
  },
  changeUserPassword: async (
    userId: bigint,
    currentPassword: string,
    newPassword: string,
    dbClient = prisma
  ) => {
    /* Check if the current password is valid */
    const data = await getPasswordUserRecordByUserId(userId, dbClient);

    if (data.is_demo) {
      throw APIError.forbidden(
        'Password changes are not allowed for demo accounts.',
        UserErrorCodes.DemoPasswordChangeNotAllowed
      );
    }

    const isValid = cryptoUtils.verifyPassword(currentPassword, data.password);
    if (!isValid) {
      throw APIError.notAuthorized('Wrong credentials');
    }

    /* Change the password */
    const hashedPassword = cryptoUtils.hashPassword(newPassword);
    await dbClient.users.update({
      where: { user_id: userId },
      data: { password: hashedPassword },
    });

    await SessionManager.endAllSessionsForUser(userId, dbClient);
  },
  getFirstUserTransactionDate: async (
    userId: bigint,
    dbClient = prisma
  ): Promise<
    | {
        date_timestamp: number;
        month: number;
        year: number;
      }
    | undefined
  > => {
    const data =
      await dbClient.$queryRaw`SELECT date_timestamp, MONTH (FROM_UNIXTIME(date_timestamp)) as 'month', YEAR (FROM_UNIXTIME(date_timestamp)) as 'year', entities.users_user_id
                                          FROM transactions
                                            left join entities
                                          ON entities_entity_id = entities.entity_id
                                          WHERE users_user_id = ${userId}
                                          ORDER BY date_timestamp ASC
                                            LIMIT 1`;
    if (!Array.isArray(data) || data.length === 0) return undefined;

    // Depending on the MySQL version, MONTH()/YEAR() may come back as BigInt (e.g. 8.0) or number (e.g. 8.4)
    const row = data[0];
    return {
      date_timestamp: Number(row.date_timestamp),
      month: Number(row.month),
      year: Number(row.year),
    };
  },
  getUserCategoriesEntitiesTags: async (
    userId: bigint,
    dbClient = prisma
  ): Promise<CategoriesEntitiesTagsOutput> => {
    const categories = await CategoryService.getAllCategoriesForUser(
      userId,
      {
        category_id: true,
        name: true,
        type: true,
        icon_key: true,
        system_key: true,
      },
      dbClient
    );

    const entities = await EntityService.getAllEntitiesForUser(
      userId,
      {
        entity_id: true,
        name: true,
      },
      dbClient
    );

    const tags = await TagService.getAllTagsForUser(
      userId,
      {
        tag_id: true,
        name: true,
        description: true,
      },
      dbClient
    );

    return {
      categories: categories.map((cat) => {
        return {
          category_id: cat.category_id as bigint,
          name: cat.name as string,
          type: cat.type as string,
          icon_key: cat.icon_key as string,
        };
      }),
      entities: entities.map((ent) => {
        return { entity_id: ent.entity_id as bigint, name: ent.name as string };
      }),
      tags: tags.map((tag) => {
        return {
          tag_id: tag.tag_id as bigint,
          name: tag.name as string,
          description: tag.description as string,
        };
      }),
    };
  },
  autoPopulateDemoData: async (userId: bigint, dbClient = undefined) =>
    DemoDataManager.createMockData(userId, dbClient),
  sendOtpForRecovery: async (username: string, translator: Translator, dbClient = undefined) =>
    performDatabaseRequest(async (prismaTx) => {
      // Get user
      const data = await findRecoveryUserRecordByUsername(username, prismaTx);
      // Unknown usernames get the same answer as known ones
      if (!data) return;

      if (data.is_demo) {
        throw APIError.forbidden(
          'Password changes are not allowed for demo accounts.',
          UserErrorCodes.DemoPasswordChangeNotAllowed
        );
      }

      // Generate otp
      const otp = cryptoUtils.generateNumericOTP(6);
      const hashedOtp = cryptoUtils.hashPassword(otp);

      // Remove all expired otp's from db
      await prismaTx.otp_codes.deleteMany({
        where: {
          OR: [
            {
              expires_at: {
                lt: DateTimeUtils.getCurrentUnixTimestamp(),
              },
            },
            {
              users_user_id: data.user_id,
            },
          ],
        },
      });

      // Store otp in bd
      const trustLimitSecs = 15 * 60;
      await prismaTx.otp_codes.create({
        data: {
          users_user_id: data.user_id,
          code: hashedOtp,
          used: false,
          created_at: DateTimeUtils.getCurrentUnixTimestamp(),
          expires_at: DateTimeUtils.getCurrentUnixTimestamp() + trustLimitSecs,
        },
      });

      // Send email
      const emailMessage = `
      <p>${translator('common.hi')} <b>${username}</b>,</p>
      <p>${translator('passwordRecovery.otpRecoveryContextualization')} ${translator('passwordRecovery.otpPrefix')}</p>
      <p>${translator('passwordRecovery.yourOtp')}: <span style="font-size: 1.2em;font-weight: bold;">${otp}</span></p>
      <p>${translator('passwordRecovery.otpExpirationTimeText')} ${translator('passwordRecovery.otpIfRequestNotMadeText')}</p>
      <p>${translator('passwordRecovery.otpDoNotShareText')}</p>
      <br>
      <p><em>${translator('common.bestRegards')},</em></p>
      <p><b><em>${translator('common.myfin')}</em></b></p>
    `;
      await EmailService.sendEmail(
        data.email,
        translator('passwordRecovery.resetYourPassword'),
        emailMessage,
        emailMessage
      );
    }, dbClient),
  setNewPassword: async (
    username: string,
    otp: string,
    newPassword: string,
    dbClient = undefined
  ) => {
    const passwordWasChanged = await performDatabaseRequest(async (prismaTx) => {
      // Get user
      const data = await findRecoveryUserRecordByUsername(username, prismaTx);
      if (!data) return false;

      if (data.is_demo) {
        throw APIError.forbidden(
          'Password changes are not allowed for demo accounts.',
          UserErrorCodes.DemoPasswordChangeNotAllowed
        );
      }

      // Validate otp
      const code = await prismaTx.otp_codes.findFirst({
        where: {
          users_user_id: data.user_id,
          expires_at: {
            gte: DateTimeUtils.getCurrentUnixTimestamp(),
          },
        },
      });
      if (!code) return false;

      if (!cryptoUtils.verifyPassword(otp, code.code)) {
        // Wrong codes are counted, and the code stops working after too many
        const updatedCode = await prismaTx.otp_codes.update({
          where: { otp_id: code.otp_id },
          data: { failed_attempts: { increment: 1 } },
        });
        if (updatedCode.failed_attempts >= MAX_OTP_FAILED_ATTEMPTS) {
          await prismaTx.otp_codes.delete({ where: { otp_id: code.otp_id } });
        }
        return false;
      }

      // A code works only once
      await prismaTx.otp_codes.deleteMany({ where: { users_user_id: data.user_id } });

      // Update password
      const hashedPassword = cryptoUtils.hashPassword(newPassword);
      await prismaTx.users.update({
        where: { user_id: data.user_id },
        data: { password: hashedPassword },
      });

      // The password update above holds the user's row lock, as revokeAllForUser needs
      await SessionManager.endAllSessionsForUser(data.user_id, prismaTx);
      await McpAuthService.revokeAllForUser(data.user_id, prismaTx);
      return true;
    }, dbClient);

    // Thrown after the transaction so that the failed attempt is saved
    if (!passwordWasChanged) {
      throw APIError.notAuthorized('OTP Not Valid');
    }
  },
  changeCurrency: async (userId: bigint, currency: string, dbClient = undefined) => {
    const supportedCurrencyCodes = Object.values(MYFIN.CURRENCIES).map((currency) => currency.code);
    if (!supportedCurrencyCodes.includes(currency)) {
      throw APIError.notAcceptable('Currency Not Supported');
    }
    return performDatabaseRequest(async (prismaTx) => {
      await prismaTx.users.update({
        where: { user_id: userId },
        data: { currency: currency },
      });
    }, dbClient);
  },
  setAnnualPlanningEnabled: async (userId: bigint, enabled: boolean, dbClient = undefined) =>
    performDatabaseRequest(async (prismaTx) => {
      await prismaTx.users.update({
        where: { user_id: userId },
        data: { annual_planning_enabled: enabled },
      });
    }, dbClient),
  updateAnnouncementSettings: async (
    userId: bigint,
    settings: Pick<
      Prisma.usersUncheckedUpdateInput,
      'last_seen_announcement_id' | 'show_announcements_on_login'
    >,
    dbClient = undefined
  ) =>
    performDatabaseRequest(
      async (prismaTx) =>
        prismaTx.users.update({
          where: { user_id: userId },
          data: settings,
          select: { last_seen_announcement_id: true, show_announcements_on_login: true },
        }),
      dbClient
    ),
  backupUser: async (userId: bigint, dbClient = undefined) => {
    return performDatabaseRequest(
      async (prismaTx) => {
        return BackupManager.createBackup(userId, prismaTx);
      },
      dbClient,
      { timeout: 60_000 }
    );
  },
  restoreUser(userId: bigint, data: BackupData, dbClient = undefined) {
    return performDatabaseRequest(
      async (prismaTx) => {
        return BackupManager.restoreBackup(userId, data, prismaTx);
      },
      dbClient,
      { timeout: 60_000 }
    );
  },
  deleteAllUserData(userId: bigint, dbClient = undefined) {
    return performDatabaseRequest(
      async (prismaTx) => {
        const promises = [];

        // Assets can point at accounts, and both are deleted below at the same time
        await prismaTx.invest_assets.updateMany({
          where: { users_user_id: userId },
          data: { accounts_account_id: null },
        });

        // Delete annual planning configuration (margins, routes and moves also cascade from categories)
        await prismaTx.annual_plan_moves.deleteMany({ where: { users_user_id: userId } });
        await prismaTx.category_surplus_routes.deleteMany({ where: { users_user_id: userId } });
        await prismaTx.category_annual_plans.deleteMany({ where: { users_user_id: userId } });
        await prismaTx.annual_plan_years.deleteMany({ where: { users_user_id: userId } });

        // Delete all current budgets
        await prismaTx.budgets_has_categories.deleteMany({
          where: {
            budgets_users_user_id: userId,
          },
        });

        promises.push(
          prismaTx.budgets.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current transactions
        await prismaTx.transaction_has_tags.deleteMany({
          where: {
            tags: {
              users_user_id: userId,
            },
          },
        });

        promises.push(TransactionService.deleteAllTransactionsFromUser(userId, prismaTx));

        // Delete all current goals
        await prismaTx.goal_has_account.deleteMany({
          where: {
            goals: {
              users_user_id: userId,
            },
          },
        });

        promises.push(
          prismaTx.goals.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current categories
        promises.push(
          prismaTx.categories.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current entities
        promises.push(
          prismaTx.entities.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current tags
        promises.push(
          prismaTx.tags.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current accounts
        promises.push(AccountService.deleteBalanceSnapshotsForUser(userId, prismaTx));
        promises.push(
          prismaTx.accounts.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current rules
        promises.push(
          prismaTx.rules.deleteMany({
            where: { users_user_id: userId },
          })
        );

        // Delete all current investment transactions
        promises.push(InvestTransactionsService.deleteAllTransactionsForUser(userId, prismaTx));

        // Delete all current investment assets
        promises.push(
          prismaTx.invest_assets.deleteMany({
            where: { users_user_id: userId },
          })
        );
        promises.push(InvestAssetService.deleteAllAssetEvoSnapshotsForUser(userId, prismaTx));

        await Promise.all(promises);
      },
      dbClient,
      { timeout: 60_000 }
    );
  },
  getAllDemoUserIds: async (dbClient = prisma): Promise<bigint[]> => {
    const users = await performDatabaseRequest(async (prismaTx) => {
      return prismaTx.$queryRaw<Array<{ user_id: bigint }>>`
        SELECT user_id
        FROM users
        WHERE is_demo = true
      `;
    }, dbClient);

    return users.map((user) => user.user_id);
  },
};
export default userService;
