import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import { notMarketChangeSql } from '../utils/marketChangesSql.js';
import ConvertUtils from '../utils/convertUtils.js';
import UserService from './userService.js';

interface BalanceSnapshot {
  month: number;
  year: number;
  account_snapshots: Array<any>;
}

interface BalanceSnapshotRow {
  accounts_account_id: bigint;
  month: number;
  year: number;
  balance: bigint;
}

export type AccountType = {
  account_id: number;
  name: string;
  type: string;
  description: string;
  status: string;
  exclude_from_budgets: boolean;
  current_balance: number;
  color_gradient?: string;
  users_user_id: number;
};

export type CreateAccountType = {
  name: string;
  type: string;
  description: string;
  status: string;
  exclude_from_budgets: boolean;
  current_balance: number;
  color_gradient?: string;
  users_user_id: bigint;
};

export type UpdateAccountType = {
  account_id: bigint;
  new_name: string;
  new_type: string;
  new_description: string;
  new_status: string;
  exclude_from_budgets: boolean;
  current_balance: number;
  color_gradient?: string;
  users_user_id: bigint;
};

type AccountListRow = { account_id: bigint } & Record<string, unknown>;

class AccountService {
  static async createAccount(account: CreateAccountType, userId: bigint, dbClient = prisma) {
    const accountObj = {
      ...account,
    };
    // eslint-disable-next-line no-param-reassign
    accountObj.users_user_id = userId;
    // eslint-disable-next-line no-param-reassign
    accountObj.current_balance = ConvertUtils.convertFloatToBigInteger(account.current_balance);
    return dbClient.accounts.create({
      data: accountObj,
    });
  }

  static async getAccountsForUser(
    userId: bigint,
    selectConfig: Prisma.accountsSelect = undefined,
    dbClient = prisma
  ) {
    return dbClient.accounts.findMany({
      where: {
        users_user_id: userId,
      },
      select: selectConfig,
    });
  }

  static async getActiveAccountsForUser(userId: bigint, dbClient = prisma) {
    return dbClient.accounts.findMany({
      where: {
        users_user_id: userId,
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
      },
    });
  }

  static async doesAccountBelongToUser(userId: bigint, accountId: bigint, dbClient = prisma) {
    const result = await dbClient.accounts.findUnique({
      where: {
        users_user_id: userId,
        account_id: accountId,
      },
    });

    return result !== null;
  }

  /**
   * Deletes an account with its transactions and balances. Its transfers also leave or reach
   * another account, so each of those accounts is rebuilt from its earliest transfer with it.
   */
  static async deleteAccount(userId: bigint, accountId: bigint, dbClient = undefined) {
    await performDatabaseRequest(
      async (prismaTx) => {
        const accountTrxFilter = {
          OR: [{ accounts_account_from_id: accountId }, { accounts_account_to_id: accountId }],
        };
        const transactions = await prismaTx.transactions.findMany({
          where: accountTrxFilter,
          select: {
            date_timestamp: true,
            accounts_account_from_id: true,
            accounts_account_to_id: true,
          },
        });

        const otherAccounts = new Map<bigint, number>();
        for (const trx of transactions) {
          for (const otherId of [trx.accounts_account_from_id, trx.accounts_account_to_id]) {
            if (!otherId || otherId === accountId) continue;
            const date = Number(trx.date_timestamp);
            otherAccounts.set(otherId, Math.min(otherAccounts.get(otherId) ?? date, date));
          }
        }

        // Tag and goal links point at the rows being deleted, so they go first
        await prismaTx.transaction_has_tags.deleteMany({ where: { transactions: accountTrxFilter } });
        await prismaTx.goal_has_account.deleteMany({ where: { accounts_account_id: accountId } });
        // The assets stay; they just no longer belong to an account
        await prismaTx.invest_assets.updateMany({
          where: { accounts_account_id: accountId },
          data: { accounts_account_id: null },
        });
        await prismaTx.transactions.deleteMany({ where: accountTrxFilter });
        await prismaTx.balances_snapshot.deleteMany({ where: { accounts_account_id: accountId } });
        await prismaTx.accounts.delete({ where: { account_id: accountId } });

        for (const [otherId, earliestDate] of otherAccounts) {
          const newBalance = await this.recalculateBalanceForAccountIncrementally(
            otherId,
            earliestDate - 1,
            prismaTx
          );
          await this.setNewAccountBalance(userId, otherId, newBalance, prismaTx);
        }
      },
      dbClient,
      { maxWait: 10_000, timeout: 120_000 }
    );
  }

  static async updateAccount(account: UpdateAccountType, userId: bigint, dbClient = prisma) {
    const accountObj = {
      ...account,
      users_user_id: userId,
    };

    return dbClient.accounts.update({
      where: { account_id: accountObj.account_id },
      data: {
        name: accountObj.new_name,
        type: accountObj.new_type,
        description: accountObj.new_description,
        exclude_from_budgets: accountObj.exclude_from_budgets,
        status: accountObj.new_status,
        color_gradient: accountObj.color_gradient,
        updated_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      },
    });
  }

  static async setNewAccountBalance(
    userId: bigint,
    accountId: bigint,
    newBalance: number,
    prismaClient = prisma
  ) {
    return prismaClient.accounts.update({
      where: {
        users_user_id: userId,
        account_id: accountId,
      },
      data: { current_balance: newBalance },
    });
  }

  /** Deletes the account's month balances from the given month onward, future months included. */
  static async removeBalanceSnapshotsForAccountFromMonth(
    accountId: bigint,
    month: number,
    year: number,
    prismaClient = prisma
  ) {
    return prismaClient.$queryRaw`DELETE
                                  FROM balances_snapshot
                                  WHERE accounts_account_id = ${accountId}
                                    AND (year > ${year} OR (year = ${year} AND month >= ${month}))`;
  }

  static async getBalanceSnapshotAtMonth(
    accId: bigint,
    month: number,
    year: number,
    prismaClient = prisma
  ): Promise<{ balance?: number } | undefined> {
    const data =
      await prismaClient.$queryRaw`SELECT truncate((coalesce(balance, 0) / 100), 2) as 'balance'
                                   FROM balances_snapshot
                                   WHERE accounts_account_id = ${accId}
                                     AND ((year = ${year} AND month <= ${month})
                                     OR (year < ${year}))
                                   ORDER BY year DESC, month DESC
                                     LIMIT 1`;
    if (Array.isArray(data)) {
      return data[0];
    } else return undefined;
  }

  static async addCustomBalanceSnapshot(
    accountId: bigint,
    month: number,
    year: number,
    newBalance: number,
    prismaClient = prisma
  ) {
    const currentTimestamp = DateTimeUtils.getCurrentUnixTimestamp();
    return prismaClient.$queryRaw`INSERT INTO balances_snapshot (accounts_account_id, month, year, balance, created_timestamp)
                                  VALUES (${accountId}, ${month}, ${year},
                                          ${newBalance},
                                          ${currentTimestamp}) ON DUPLICATE KEY
    UPDATE balance = ${newBalance},
      updated_timestamp = ${currentTimestamp};`;
  }

  static async getAllTransactionsForAccountFromDate(
    accountId: bigint,
    fromDate: number,
    prismaClient = prisma
  ): Promise<any[]> {
    return prismaClient.$queryRaw`SELECT transaction_id,
                                         transactions.date_timestamp,
                                         transactions.amount as amount,
                                         transactions.type,
                                         transactions.description,
                                         accounts_account_from_id,
                                         accounts_account_to_id
                                  FROM transactions
                                  WHERE date_timestamp >= ${fromDate}
                                    AND (accounts_account_from_id = ${accountId} OR
                                         accounts_account_to_id = ${accountId})
                                  ORDER BY date_timestamp ASC`;
  }

  /**
   * Rebuilds the account's month balances from the month of fromDate onward and returns the
   * balance after all of the account's transactions, future-dated ones included.
   *
   * Balances are only known at the end of each month, so the rebuild starts from the balance two
   * months before fromDate and replays every transaction from the month before it. Each transaction
   * writes its month and the next two. A month with no row has the balance of the latest month
   * before it that has one, which is how every reader of balances_snapshot looks balances up.
   */
  static async recalculateBalanceForAccountIncrementally(
    accountId: bigint,
    fromDate: number | bigint,
    dbClient = prisma
  ) {
    const fromMonth = DateTimeUtils.getMonthNumberFromTimestamp(Number(fromDate));
    const fromYear = DateTimeUtils.getYearFromTimestamp(Number(fromDate));

    // Every row from here on is rewritten below, so none can keep a value from an older state
    await this.removeBalanceSnapshotsForAccountFromMonth(accountId, fromMonth, fromYear, dbClient);

    const twoMonthsBefore = DateTimeUtils.decrementMonthByX(fromMonth, fromYear, 2);
    const priorSnapshot = await this.getBalanceSnapshotAtMonth(
      accountId,
      twoMonthsBefore.month,
      twoMonthsBefore.year,
      dbClient
    );
    let balance: number = ConvertUtils.convertFloatToBigInteger(priorSnapshot?.balance || '0') || 0;

    const replayStart = DateTimeUtils.getUnixTimestampFromDate(
      new Date(fromYear, fromMonth - 2, 1)
    );
    const trxList = await this.getAllTransactionsForAccountFromDate(
      accountId,
      replayStart,
      dbClient
    );

    for (const trx of trxList) {
      const trxDate = Number.parseInt(trx.date_timestamp, 10);
      const month = DateTimeUtils.getMonthNumberFromTimestamp(trxDate);
      const year = DateTimeUtils.getYearFromTimestamp(trxDate);

      let trxAmount = Number.parseInt(trx.amount, 10);
      if (
        trx.type === MYFIN.TRX_TYPES.EXPENSE ||
        (trx.type === MYFIN.TRX_TYPES.TRANSFER &&
          trx.accounts_account_from_id &&
          trx.accounts_account_from_id == accountId)
      ) {
        trxAmount *= -1;
      }
      balance += trxAmount;

      await Promise.all(
        [0, 1, 2].map((offset) => {
          const snapshotMonth = DateTimeUtils.incrementMonthByX(month, year, offset);
          return this.addCustomBalanceSnapshot(
            accountId,
            snapshotMonth.month,
            snapshotMonth.year,
            balance,
            dbClient
          );
        })
      );
    }

    return balance;
  }

  static async changeBalance(
    userId: bigint,
    accountId: bigint,
    offsetAmount: number,
    prismaClient = prisma
  ) {
    return prismaClient.$queryRaw`UPDATE accounts
                                  SET current_balance   = current_balance + ${offsetAmount},
                                      updated_timestamp = ${DateTimeUtils.getCurrentUnixTimestamp()}
                                  WHERE account_id = ${accountId}`;
  }

  static async getAmountForInvestmentAccountsInMonth(
    categoryId: bigint,
    month: number,
    year: number,
    dbClient = undefined
  ): Promise<{
    account_balance_credit: number;
    account_balance_debit: number;
  }> {
    return performDatabaseRequest(async (prismaTx) => {
      const nextMonth = month < 12 ? month + 1 : 1;
      const nextMonthsYear = month < 12 ? year : year + 1;
      // The month ends one second before the next month starts
      const toDate =
        DateTimeUtils.getUnixTimestampFromDate(new Date(nextMonthsYear, nextMonth - 1, 1)) - 1;
      const fromDate = DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1));

      const amounts =
        await prismaTx.$queryRaw`SELECT sum(if(transactions.type = 'I', amount, 0)) as 'account_balance_credit', sum(if(transactions.type = 'E' OR (transactions.type = 'T'), amount, 0)) as 'account_balance_debit'
                                 FROM transactions
                                        INNER JOIN accounts
                                                   on accounts.account_id =
                                                      transactions.accounts_account_from_id OR
                                                      accounts.account_id =
                                                      transactions.accounts_account_to_id
                                 WHERE date_timestamp between ${fromDate} AND ${toDate}
                                   AND categories_category_id = ${categoryId}
                                   AND (accounts.type = 'INVAC' AND transactions.type != 'T')
                                   AND ${notMarketChangeSql()} `;
      return amounts[0] as { account_balance_credit: number; account_balance_debit: number };
    }, dbClient);
  }

  static async getBalancesSnapshotForMonthForUser(
    userId: bigint,
    month: number,
    year: number,
    includeInvestmentAccounts = true,
    dbClient = undefined
  ): Promise<number> {
    return performDatabaseRequest(async (prismaTx) => {
      const accounts = await prismaTx.accounts.findMany({
        where: {
          users_user_id: userId,
        },
        select: {
          account_id: true,
          type: true,
        },
      });

      const balancePromises = [];
      for (const account of accounts) {
        if (includeInvestmentAccounts || account.type !== MYFIN.ACCOUNT_TYPES.INVESTING) {
          balancePromises.push(
            this.getBalanceSnapshotAtMonth(account.account_id, month, year, prismaTx)
          );
        }
      }

      const balances = await Promise.all(balancePromises);
      const balance = balances.reduce((result, current) => {
        const balanceSnapshotAtMonth = Number.parseFloat(String(current?.balance || 0));
        if (balanceSnapshotAtMonth) {
          return result + balanceSnapshotAtMonth;
        } else return result;
      }, 0);

      return balance;
    }, dbClient);
  }

  static async getCountOfUserAccounts(userId, dbClient = prisma) {
    return dbClient.accounts.count({
      where: { users_user_id: userId },
    });
  }


  static async recalculateAndSetAccountBalance(
    userId: bigint,
    accountId: bigint,
    dbClient = undefined
  ) {
    await performDatabaseRequest(async (dbTx) => {
      const recalculatedBalance = await this.recalculateBalanceForAccountIncrementally(
        accountId,
        0,
        dbTx
      );
      await this.setNewAccountBalance(userId, accountId, recalculatedBalance, dbTx);
    }, dbClient);
  }

  static async getUserAccountsBalanceSnapshot(
    userId,
    dbClient = prisma
  ): Promise<Array<BalanceSnapshot>> {
    return performDatabaseRequest(async (prismaTx) => {
      const snapArr: Array<BalanceSnapshot> = [];

      // If user has no accounts, return immediately an empty array
      if (!((await this.getCountOfUserAccounts(userId, prismaTx)) != 0)) {
        return snapArr;
      }
      const firstUserTransactionDate = await UserService.getFirstUserTransactionDate(
        userId,
        prismaTx
      );
      if (!firstUserTransactionDate) return snapArr;

      let firstMonth = firstUserTransactionDate.month;
      let firstYear = firstUserTransactionDate.year;

      const currentMonth = DateTimeUtils.getMonthNumberFromTimestamp(
        DateTimeUtils.getCurrentUnixTimestamp()
      );
      const currentYear = DateTimeUtils.getYearFromTimestamp(
        DateTimeUtils.getCurrentUnixTimestamp()
      );
      const userAccounts = await prismaTx.accounts.findMany({
        where: {
          users_user_id: userId,
        },
        select: {
          account_id: true,
        },
      });

      const balanceSnapshots = await prismaTx.balances_snapshot.findMany({
        where: {
          accounts_account_id: {
            in: userAccounts.map((account) => account.account_id),
          },
          OR: [
            { year: { lt: currentYear } },
            { year: currentYear, month: { lte: currentMonth } },
          ],
        },
        select: {
          accounts_account_id: true,
          month: true,
          year: true,
          balance: true,
        },
      });

      const snapshotsByAccount = new Map<string, BalanceSnapshotRow[]>();
      for (const snapshot of balanceSnapshots) {
        const accountKey = snapshot.accounts_account_id.toString();
        const accountSnapshots = snapshotsByAccount.get(accountKey) ?? [];
        accountSnapshots.push(snapshot);
        snapshotsByAccount.set(accountKey, accountSnapshots);
      }

      for (const accountSnapshots of snapshotsByAccount.values()) {
        accountSnapshots.sort((left, right) => {
          if (left.year !== right.year) return left.year - right.year;
          return left.month - right.month;
        });
      }

      const snapshotIndexesByAccount = new Map<string, number>();
      const latestBalancesByAccount = new Map<string, number>();

      // Get balance snapshots for all accounts every month in between the first transaction and right now.
      while (
        DateTimeUtils.monthIsEqualOrPriorTo(firstMonth, firstYear, currentMonth, currentYear)
      ) {
        const accountSnapshots = userAccounts.map((account) => {
          const accountKey = account.account_id.toString();
          const snapshots = snapshotsByAccount.get(accountKey) ?? [];
          let snapshotIndex = snapshotIndexesByAccount.get(accountKey) ?? 0;

          while (snapshotIndex < snapshots.length) {
            const snapshot = snapshots[snapshotIndex];
            const snapshotIsAtOrBeforeMonth =
              snapshot.year < firstYear ||
              (snapshot.year === firstYear && snapshot.month <= firstMonth);

            if (!snapshotIsAtOrBeforeMonth) break;

            latestBalancesByAccount.set(
              accountKey,
              ConvertUtils.convertBigIntegerToFloat(snapshot.balance)
            );
            snapshotIndex++;
          }

          snapshotIndexesByAccount.set(accountKey, snapshotIndex);

          return {
            account_id: account.account_id,
            balance: latestBalancesByAccount.get(accountKey) ?? 0,
          };
        });

        snapArr.push({
          month: firstMonth,
          year: firstYear,
          account_snapshots: accountSnapshots,
        });

        if (firstMonth < 12) firstMonth++;
        else {
          firstMonth = 1;
          firstYear++;
        }
      }
      /* Logger.addStringifiedLog(snapArr); */
      return snapArr;
    }, dbClient);
  }

  static async recalculateAllUserAccountsBalances(userId: bigint, dbClient = prisma) {
    await performDatabaseRequest(async (dbTx) => {
      const userAccounts = await this.getAccountsForUser(userId, { account_id: true }, dbTx);
      const promises = [];
      for (const account of userAccounts) {
        promises.push(this.recalculateAndSetAccountBalance(userId, account.account_id, dbTx));
      }

      await Promise.all(promises);
    }, dbClient);
  }

  static async getAccountPage(
    userId: bigint,
    {
      page = 0,
      page_size = 20,
      include_inactive = true,
      search_description = false,
      search,
      types,
    }: {
      page?: number;
      page_size?: number;
      include_inactive?: boolean;
      search_description?: boolean;
      search?: string;
      types?: string[];
    }
  ) {
    return performDatabaseRequest(async (dbTx) => {
      const descriptionMatch = search_description && search
        ? Prisma.sql`OR LOCATE(LOWER(${search}), LOWER(description)) > 0`
        : Prisma.empty;
      const where = Prisma.sql`WHERE users_user_id = ${userId}
        ${include_inactive ? Prisma.empty : Prisma.sql`AND status = ${MYFIN.ACCOUNT_STATUS.ACTIVE}`}
        ${search ? Prisma.sql`AND (LOCATE(LOWER(${search}), LOWER(name)) > 0 ${descriptionMatch})` : Prisma.empty}
        ${types?.length ? Prisma.sql`AND type IN (${Prisma.join(types)})` : Prisma.empty}`;
      const [total] = await dbTx.$queryRaw<{ count: bigint }[]>`
        SELECT COUNT(*) AS count FROM accounts ${where}`;
      const results = await dbTx.$queryRaw<AccountListRow[]>`
        SELECT account_id, name, type, description, status, color_gradient,
               exclude_from_budgets, current_balance / 100 AS balance, users_user_id
        FROM accounts ${where}
        ORDER BY status, ABS(current_balance) DESC, account_id
        LIMIT ${page_size} OFFSET ${page * page_size}`;
      return { results, count: Number(total.count) };
    });
  }

  static async getAllAccountsForUserWithAmounts(
    userId: bigint,
    onlyActive = false,
    dbClient = undefined
  ) {
    return performDatabaseRequest(async (dbTx) => {
      return dbTx.$queryRaw<AccountListRow[]>`SELECT a.account_id,
                                   a.name,
                                   a.type,
                                   a.description,
                                   a.status,
                                   a.color_gradient,
                                   a.exclude_from_budgets,
                                   (a.current_balance / 100) as 'balance', a.users_user_id
                            FROM accounts a
                            WHERE users_user_id = ${userId}
                              AND a.status LIKE ${onlyActive ? MYFIN.ACCOUNT_STATUS.ACTIVE : '%'}
                            ORDER BY abs(balance) DESC, case when a.status = ${
                              MYFIN.ACCOUNT_STATUS.INACTIVE
                            } then 1 else 0 end`;
    }, dbClient);
  }

  static async deleteBalanceSnapshotsForUser(userId: bigint, dbClient = prisma) {
    return dbClient.$queryRaw`DELETE
    balances_snapshot FROM balances_snapshot 
      LEFT JOIN accounts ON accounts.account_id = balances_snapshot.accounts_account_id
      WHERE users_user_id =
    ${userId} `;
  }
}

export default AccountService;
