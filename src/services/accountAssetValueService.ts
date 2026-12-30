import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import ConvertUtils from '../utils/convertUtils.js';
import AccountService, {
  type CreateAccountType,
  type UpdateAccountType,
} from './accountService.js';
import TransactionService from './transactionService.js';

/*
 * Investment accounts that follow the value of their assets. An account can be linked to some of
 * the user's investment assets, and MyFin shows how far its balance is from their value. The
 * difference is only ever added as a normal transaction, after the user confirms it, in the
 * Market changes category, which MyFin manages and which never counts as income or expenses.
 */

const MARKET_CHANGES = MYFIN.CATEGORY_SYSTEM_KEYS.MARKET_CHANGES;
// Typed values and values MyFin computes; carried and generated rows only repeat an older value
const VALUATION_SOURCES = ['observed', 'legacy', 'auto'];

type Db = Prisma.TransactionClient | typeof prisma;

export type LinkedAssetValue = {
  asset_id: bigint;
  name: string;
  ticker: string | null;
  value: number;
  /** Month and year of the asset's last valuation, or null when it was never valued */
  value_month: number | null;
  value_year: number | null;
  /** True when the last valuation is from before the current month */
  is_outdated: boolean;
};

export type AccountAssetValue = {
  linked_assets: LinkedAssetValue[];
  assets_value: number;
  /** Assets' value minus the account balance: positive for a gain, negative for a loss */
  asset_value_difference: number;
};

type AssetValueCents = {
  accountId: bigint;
  asset: Omit<LinkedAssetValue, 'value'>;
  valueCents: bigint;
};

export type AssetLinkInput = {
  follows_asset_value?: boolean;
  asset_ids?: Array<number | bigint>;
};

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

const getMarketChangesCategory = (userId: bigint, dbClient: Db = prisma) =>
  dbClient.categories.findFirst({
    where: { users_user_id: userId, system_key: MARKET_CHANGES },
  });

/**
 * Returns the user's Market changes category, creating it the first time. Run it outside a longer
 * database transaction: a request that loses a race to create it then sees the winner's row.
 * @param name - the category name in the user's language, used only when it is created
 */
const ensureMarketChangesCategory = async (userId: bigint, name: string) => {
  const existing = await getMarketChangesCategory(userId);
  if (existing) return existing;

  // A category with the same name may already exist, so try a numbered name after that
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      return await prisma.categories.create({
        data: {
          users_user_id: userId,
          system_key: MARKET_CHANGES,
          name: attempt === 1 ? name : `${name} (${attempt})`,
          description: '',
          type: 'M',
          color_gradient: 'green-gradient',
          icon_key: 'investments',
          status: MYFIN.CATEGORY_STATUS.ACTIVE,
          exclude_from_budgets: 1,
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const created = await getMarketChangesCategory(userId);
      if (created) return created;
    }
  }
  throw APIError.internalServerError('Could not create the Market changes category.');
};

const isMarketChangesCategory = async (
  userId: bigint,
  categoryId: bigint | number,
  dbClient: Db = prisma
) => {
  const category = await dbClient.categories.findFirst({
    where: { users_user_id: userId, category_id: BigInt(categoryId) },
    select: { system_key: true },
  });
  return category?.system_key === MARKET_CHANGES;
};

/**
 * Links an account to assets or turns the link off. A field left out keeps its stored value, so
 * clients that don't know about links (such as older Android versions) never change them.
 * Only investment accounts can follow assets, and an asset belongs to one account at most.
 */
const saveAssetLinks = async (
  userId: bigint,
  accountId: bigint,
  input: AssetLinkInput,
  dbClient: Db = prisma
) => {
  const account = await dbClient.accounts.findFirst({
    where: { users_user_id: userId, account_id: accountId },
    select: { type: true, follows_asset_value: true },
  });
  if (!account) throw APIError.notAuthorized();

  if (account.type !== MYFIN.ACCOUNT_TYPES.INVESTING) {
    // An account that is no longer an investment account stops following its assets
    if (input.follows_asset_value) {
      throw APIError.badRequest('Only investment accounts can follow the value of their assets.');
    }
    if (account.follows_asset_value) {
      await dbClient.accounts.update({
        where: { account_id: accountId },
        data: { follows_asset_value: false },
      });
    }
    await unlinkAllAssets(accountId, dbClient);
    return;
  }

  const follows = input.follows_asset_value ?? account.follows_asset_value;
  if (input.follows_asset_value !== undefined) {
    await dbClient.accounts.update({
      where: { account_id: accountId },
      data: { follows_asset_value: follows },
    });
  }
  if (!follows) {
    await unlinkAllAssets(accountId, dbClient);
    return;
  }
  if (input.asset_ids === undefined) return;

  const assetIds = [...new Set(input.asset_ids.map((id) => BigInt(id)))];
  const assets = await dbClient.invest_assets.findMany({
    where: { users_user_id: userId, asset_id: { in: assetIds } },
    select: { asset_id: true, name: true, accounts_account_id: true },
  });
  if (assets.length !== assetIds.length) throw APIError.notAuthorized();
  const taken = assets.find(
    (asset) => asset.accounts_account_id != null && asset.accounts_account_id !== accountId
  );
  if (taken) {
    throw APIError.badRequest(`${taken.name} already belongs to another account.`);
  }

  await dbClient.invest_assets.updateMany({
    where: { accounts_account_id: accountId, asset_id: { notIn: assetIds } },
    data: { accounts_account_id: null },
  });
  if (assetIds.length > 0) {
    await dbClient.invest_assets.updateMany({
      where: { users_user_id: userId, asset_id: { in: assetIds } },
      data: { accounts_account_id: accountId },
    });
  }
};

const unlinkAllAssets = (accountId: bigint, dbClient: Db = prisma) =>
  dbClient.invest_assets.updateMany({
    where: { accounts_account_id: accountId },
    data: { accounts_account_id: null },
  });

/**
 * The value of every asset linked to the given accounts: the asset's latest monthly value up to
 * the current month, the same value the Investments screen shows.
 */
const getLinkedAssetValues = async (
  userId: bigint,
  accountIds: bigint[],
  dbClient: Db = prisma
): Promise<AssetValueCents[]> => {
  if (accountIds.length === 0) return [];
  const assets = await dbClient.invest_assets.findMany({
    where: { users_user_id: userId, accounts_account_id: { in: accountIds } },
    select: { asset_id: true, name: true, ticker: true, accounts_account_id: true },
    orderBy: [{ name: 'asc' }, { asset_id: 'asc' }],
  });
  if (assets.length === 0) return [];

  const currentMonth = DateTimeUtils.getMonthNumberFromTimestamp();
  const currentYear = DateTimeUtils.getYearFromTimestamp();
  const snapshots = await dbClient.$queryRaw<
    Array<{
      asset_id: bigint;
      month: number | bigint;
      year: number | bigint;
      current_value: bigint | number;
      valuation_source: string;
    }>
  >`SELECT invest_assets_asset_id AS asset_id, month, year, current_value, valuation_source
    FROM invest_asset_evo_snapshot
    WHERE invest_assets_asset_id IN (${Prisma.join(assets.map((asset) => asset.asset_id))})
      AND (year < ${currentYear} OR (year = ${currentYear} AND month <= ${currentMonth}))
    ORDER BY year DESC, month DESC`;

  return assets.map((asset) => {
    const own = snapshots.filter((row) => BigInt(row.asset_id) === asset.asset_id);
    const latest = own[0];
    const valued = own.find((row) => VALUATION_SOURCES.includes(row.valuation_source));
    const valueMonth = valued ? Number(valued.month) : null;
    const valueYear = valued ? Number(valued.year) : null;
    return {
      accountId: asset.accounts_account_id as bigint,
      valueCents: BigInt(latest?.current_value ?? 0),
      asset: {
        asset_id: asset.asset_id,
        name: asset.name,
        ticker: asset.ticker,
        value_month: valueMonth,
        value_year: valueYear,
        is_outdated:
          valueYear == null ||
          valueYear < currentYear ||
          (valueYear === currentYear && valueMonth < currentMonth),
      },
    };
  });
};

const summarize = (balanceCents: bigint, assets: AssetValueCents[]) => {
  const totalCents = assets.reduce((total, item) => total + item.valueCents, 0n);
  return {
    totalCents,
    differenceCents: totalCents - balanceCents,
    value: {
      linked_assets: assets.map((item) => ({
        ...item.asset,
        value: ConvertUtils.convertBigIntegerToFloat(item.valueCents),
      })),
      assets_value: ConvertUtils.convertBigIntegerToFloat(totalCents),
      asset_value_difference: ConvertUtils.convertBigIntegerToFloat(totalCents - balanceCents),
    } satisfies AccountAssetValue,
  };
};

/**
 * Adds `follows_asset_value` to every account and, to accounts that follow their assets, the
 * linked assets with their values and the difference to the balance. Uses one query for the
 * accounts and two for their assets, whatever the number of accounts.
 */
const addAssetValuesToAccounts = async <T extends { account_id: bigint | number }>(
  userId: bigint,
  accounts: T[],
  dbClient: Db = prisma
): Promise<Array<T & Partial<AccountAssetValue> & { follows_asset_value: boolean }>> => {
  if (accounts.length === 0) return [];
  const stored = await dbClient.accounts.findMany({
    where: {
      users_user_id: userId,
      account_id: { in: accounts.map((account) => BigInt(account.account_id)) },
    },
    select: { account_id: true, follows_asset_value: true, current_balance: true },
  });
  const byId = new Map(stored.map((account) => [account.account_id.toString(), account]));
  const following = stored
    .filter((account) => account.follows_asset_value)
    .map((account) => account.account_id);
  const assetValues = await getLinkedAssetValues(userId, following, dbClient);

  return accounts.map((account) => {
    const row = byId.get(account.account_id.toString());
    if (!row?.follows_asset_value) return { ...account, follows_asset_value: false };
    const own = assetValues.filter((item) => item.accountId === row.account_id);
    return {
      ...account,
      follows_asset_value: true,
      ...summarize(row.current_balance ?? 0n, own).value,
    };
  });
};

const getFollowingAccount = async (userId: bigint, accountId: bigint, dbClient: Db) => {
  const account = await dbClient.accounts.findFirst({
    where: { users_user_id: userId, account_id: accountId },
    select: {
      account_id: true,
      name: true,
      follows_asset_value: true,
      current_balance: true,
    },
  });
  if (!account) throw APIError.notAuthorized();
  if (!account.follows_asset_value) {
    throw APIError.badRequest('This account does not follow the value of its assets.');
  }
  return account;
};

/** The account balance, each linked asset's value and the difference, for the update dialog. */
const getAccountAssetValue = (userId: bigint, accountId: bigint, dbClient = undefined) =>
  performDatabaseRequest(async (prismaTx) => {
    const account = await getFollowingAccount(userId, accountId, prismaTx);
    const assets = await getLinkedAssetValues(userId, [accountId], prismaTx);
    const category = await getMarketChangesCategory(userId, prismaTx);
    return {
      account_id: account.account_id,
      name: account.name,
      balance: ConvertUtils.convertBigIntegerToFloat(account.current_balance ?? 0n),
      ...summarize(account.current_balance ?? 0n, assets).value,
      category: category ? { category_id: category.category_id, name: category.name } : null,
    };
  }, dbClient);

export type UpdateToAssetValueInput = {
  /** The difference the user saw and confirmed, in currency units */
  expected_difference: number;
  date_timestamp: number;
  description: string;
};

/**
 * Adds the difference between the assets' value and the account balance as a transaction in the
 * Market changes category: an income into the account for a gain, an expense from it for a loss.
 * The difference is computed again here, and the request is refused if it no longer matches the
 * one the user confirmed, so a changed balance or value never adds the wrong amount.
 */
const updateToAssetValue = async (
  userId: bigint,
  accountId: bigint,
  input: UpdateToAssetValueInput,
  categoryName: string
) => {
  const category = await ensureMarketChangesCategory(userId, categoryName);
  return performDatabaseRequest(async (prismaTx) => {
    // Lock the account so two updates can't both add the same difference
    await prismaTx.$queryRaw`SELECT account_id FROM accounts WHERE account_id = ${accountId} FOR UPDATE`;
    const account = await getFollowingAccount(userId, accountId, prismaTx);
    const assets = await getLinkedAssetValues(userId, [accountId], prismaTx);
    const { differenceCents } = summarize(account.current_balance ?? 0n, assets);

    if (differenceCents === 0n) {
      throw APIError.badRequest('The balance already matches the value of the assets.');
    }
    if (
      differenceCents !== BigInt(ConvertUtils.convertFloatToBigInteger(input.expected_difference))
    ) {
      throw APIError.conflict(
        'The balance or the value of the assets changed. Check the new difference and try again.'
      );
    }

    const isGain = differenceCents > 0n;
    const amountCents = isGain ? differenceCents : -differenceCents;
    return TransactionService.createTransaction(
      userId,
      {
        amount: ConvertUtils.convertBigIntegerToFloat(amountCents),
        type: isGain ? MYFIN.TRX_TYPES.INCOME : MYFIN.TRX_TYPES.EXPENSE,
        description: input.description,
        account_from_id: isGain ? undefined : accountId,
        account_to_id: isGain ? accountId : undefined,
        category_id: category.category_id,
        date_timestamp: input.date_timestamp,
        is_essential: false,
      },
      prismaTx
    );
  });
};

/** Income into the account or expenses from it; transfers are money moved, never a value change */
const accountValueChangeWhere = (accountId: bigint): Prisma.transactionsWhereInput => ({
  OR: [
    { type: MYFIN.TRX_TYPES.INCOME, accounts_account_to_id: accountId },
    { type: MYFIN.TRX_TYPES.EXPENSE, accounts_account_from_id: accountId },
  ],
});

export type OlderUpdatesFilter = {
  category_id?: number | bigint | null;
  description?: string;
};

/**
 * Income and expenses of one account that are not in Market changes yet, so the user can pick
 * the value changes they added by hand before. Filtered by category and by description text.
 */
const getOlderUpdates = (
  userId: bigint,
  accountId: bigint,
  filter: OlderUpdatesFilter,
  dbClient = undefined
) =>
  performDatabaseRequest(async (prismaTx) => {
    const account = await prismaTx.accounts.findFirst({
      where: { users_user_id: userId, account_id: accountId },
      select: { account_id: true },
    });
    if (!account) throw APIError.notAuthorized();
    const marketChanges = await getMarketChangesCategory(userId, prismaTx);
    const description = filter.description?.trim();

    const rows = await prismaTx.transactions.findMany({
      where: {
        AND: [
          accountValueChangeWhere(accountId),
          marketChanges
            ? {
                OR: [
                  { categories_category_id: null },
                  { categories_category_id: { not: marketChanges.category_id } },
                ],
              }
            : {},
          filter.category_id != null ? { categories_category_id: BigInt(filter.category_id) } : {},
          description ? { description: { contains: description } } : {},
        ],
      },
      select: {
        transaction_id: true,
        date_timestamp: true,
        amount: true,
        type: true,
        description: true,
        categories: { select: { category_id: true, name: true } },
      },
      orderBy: [{ date_timestamp: 'desc' }, { transaction_id: 'desc' }],
    });

    return rows.map((row) => ({
      transaction_id: row.transaction_id,
      date_timestamp: Number(row.date_timestamp),
      description: row.description ?? '',
      type: row.type,
      // Signed: positive for a gain, negative for a loss
      amount: ConvertUtils.convertBigIntegerToFloat(
        row.type === MYFIN.TRX_TYPES.INCOME ? row.amount : -row.amount
      ),
      category_id: row.categories?.category_id ?? null,
      category_name: row.categories?.name ?? null,
    }));
  }, dbClient);

/**
 * Moves the chosen income and expenses of one account to Market changes, all or none. Only the
 * category changes, so balances stay the same.
 */
const moveOlderUpdates = async (
  userId: bigint,
  accountId: bigint,
  transactionIds: Array<number | bigint>,
  categoryName: string
) => {
  const ids = [...new Set(transactionIds.map((id) => BigInt(id)))];
  if (ids.length === 0) return { moved: 0 };
  const account = await prisma.accounts.findFirst({
    where: { users_user_id: userId, account_id: accountId },
    select: { account_id: true },
  });
  if (!account) throw APIError.notAuthorized();
  const category = await ensureMarketChangesCategory(userId, categoryName);

  return performDatabaseRequest(async (prismaTx) => {
    const where = { AND: [{ transaction_id: { in: ids } }, accountValueChangeWhere(accountId)] };
    const matching = await prismaTx.transactions.count({ where });
    // A transaction of another account (or user), or a transfer, rejects the whole request
    if (matching !== ids.length) throw APIError.notAuthorized();
    const result = await prismaTx.transactions.updateMany({
      where,
      data: { categories_category_id: category.category_id },
    });
    return { moved: result.count };
  });
};

/** Creates an account and, when asked, links it to assets in the same database transaction. */
const createAccount = async (
  userId: bigint,
  account: Omit<CreateAccountType, 'users_user_id'>,
  links: AssetLinkInput,
  categoryName: string
) => {
  if (links.follows_asset_value) await ensureMarketChangesCategory(userId, categoryName);
  return performDatabaseRequest(async (prismaTx) => {
    const created = await AccountService.createAccount(
      account as CreateAccountType,
      userId,
      prismaTx as typeof prisma
    );
    if (links.follows_asset_value !== undefined || links.asset_ids !== undefined) {
      await saveAssetLinks(userId, created.account_id, links, prismaTx);
    }
    return created;
  });
};

/**
 * Updates an account and its asset links in one database transaction. Links left out of the
 * request stay as they are, unless the account stops being an investment account.
 */
const updateAccount = async (
  userId: bigint,
  account: Omit<UpdateAccountType, 'users_user_id'>,
  links: AssetLinkInput,
  categoryName: string
) => {
  if (links.follows_asset_value) await ensureMarketChangesCategory(userId, categoryName);
  return performDatabaseRequest(async (prismaTx) => {
    await AccountService.updateAccount(
      account as UpdateAccountType,
      userId,
      prismaTx as typeof prisma
    );
    await saveAssetLinks(userId, BigInt(account.account_id), links, prismaTx);
  });
};

export default {
  createAccount,
  updateAccount,
  ensureMarketChangesCategory,
  getMarketChangesCategory,
  isMarketChangesCategory,
  saveAssetLinks,
  unlinkAllAssets,
  addAssetValuesToAccounts,
  getAccountAssetValue,
  updateToAssetValue,
  getOlderUpdates,
  moveOlderUpdates,
};
