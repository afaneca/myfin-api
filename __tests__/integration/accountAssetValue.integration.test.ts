import { describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import AccountAssetValueService from '../../src/services/accountAssetValueService.js';
import AccountService from '../../src/services/accountService.js';
import BudgetService from '../../src/services/budgetService.js';
import CategoryService from '../../src/services/categoryService.js';
import EntityService from '../../src/services/entityService.js';
import StatsService from '../../src/services/statsService.js';
import UserService from '../../src/services/userService.js';
import {
  compareYearAllocations,
  getAllocationTransactions,
} from '../../src/services/yearAllocationService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';

const NAME = 'Market changes';
const now = () => ({
  month: DateTimeUtils.getMonthNumberFromTimestamp(),
  year: DateTimeUtils.getYearFromTimestamp(),
});
const previousMonth = () => DateTimeUtils.decrementMonthByX(now().month, now().year, 1);

const createUser = async (username: string) =>
  (await UserService.createUser({ username, password: '123', email: `${username}@test.com` }))
    .user_id;

const createAccount = async (userId: bigint, name: string, type = 'INVAC', balanceCents = 0n) =>
  (
    await prisma.accounts.create({
      data: {
        name,
        type,
        users_user_id: userId,
        current_balance: balanceCents,
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        exclude_from_budgets: false,
      },
    })
  ).account_id;

const createAsset = async (
  userId: bigint,
  name: string,
  valueCents: bigint,
  period = now(),
  source = 'observed'
) => {
  const asset = await prisma.invest_assets.create({
    data: {
      name,
      ticker: name.slice(0, 4).toUpperCase(),
      units: 1,
      type: 'etf',
      created_at: 1n,
      users_user_id: userId,
    },
  });
  await prisma.invest_asset_evo_snapshot.create({
    data: {
      invest_assets_asset_id: asset.asset_id,
      month: period.month,
      year: period.year,
      units: 1,
      invested_amount: valueCents,
      withdrawn_amount: 0n,
      current_value: valueCents,
      valuation_source: source,
      created_at: 1n,
      updated_at: 1n,
    },
  });
  return asset.asset_id;
};

/** An income (positive) or expense (negative) on the account, rebuilding its balance. */
const addTrx = async (
  userId: bigint,
  accountId: bigint,
  cents: bigint,
  categoryId?: bigint,
  description = '',
  date = DateTimeUtils.getCurrentUnixTimestamp()
) => {
  const trx = await prisma.transactions.create({
    data: {
      type: cents >= 0n ? 'I' : 'E',
      amount: cents >= 0n ? cents : -cents,
      date_timestamp: BigInt(date),
      accounts_account_to_id: cents >= 0n ? accountId : null,
      accounts_account_from_id: cents >= 0n ? null : accountId,
      categories_category_id: categoryId ?? null,
      description,
    },
  });
  const balance = await AccountService.recalculateBalanceForAccountIncrementally(accountId, 1);
  await AccountService.setNewAccountBalance(userId, accountId, balance);
  return trx.transaction_id;
};

const listAccount = async (userId: bigint, accountId: bigint) => {
  const accounts = await AccountAssetValueService.addAssetValuesToAccounts(
    userId,
    await AccountService.getAllAccountsForUserWithAmounts(userId)
  );
  return accounts.find((account) => account.account_id === accountId);
};

describe('linking accounts to assets', () => {
  test('links assets, shows their value and keeps links when fields are left out', async () => {
    const user = await createUser('links');
    const etfs = await createAccount(user, 'ETFs', 'INVAC', 1000000n);
    const vwce = await createAsset(user, 'VWCE', 1035000n);
    const old = await createAsset(user, 'Older', 50000n, previousMonth());

    await AccountAssetValueService.saveAssetLinks(user, etfs, {
      follows_asset_value: true,
      asset_ids: [vwce, old],
    });
    const listed = await listAccount(user, etfs);
    expect(listed).toMatchObject({
      follows_asset_value: true,
      assets_value: 10850,
      asset_value_difference: 850,
    });
    expect(listed.linked_assets.find((a) => a.asset_id === vwce)).toMatchObject({
      value: 10350,
      is_outdated: false,
    });
    expect(listed.linked_assets.find((a) => a.asset_id === old)).toMatchObject({
      value: 500,
      is_outdated: true,
      value_month: previousMonth().month,
    });

    // An older app version edits the account without the new fields
    await AccountAssetValueService.updateAccount(
      user,
      {
        account_id: etfs,
        new_name: 'ETFs renamed',
        new_type: 'INVAC',
        new_description: '',
        new_status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        exclude_from_budgets: false,
        current_balance: 0,
      },
      {},
      NAME
    );
    expect((await listAccount(user, etfs)).linked_assets).toHaveLength(2);

    // Picking fewer assets unlinks the others
    await AccountAssetValueService.saveAssetLinks(user, etfs, { asset_ids: [vwce] });
    expect((await listAccount(user, etfs)).linked_assets.map((a) => a.asset_id)).toEqual([vwce]);

    // No longer an investment account: the link goes away
    await AccountAssetValueService.updateAccount(
      user,
      {
        account_id: etfs,
        new_name: 'ETFs renamed',
        new_type: 'SAVAC',
        new_description: '',
        new_status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        exclude_from_budgets: false,
        current_balance: 0,
      },
      {},
      NAME
    );
    expect(await listAccount(user, etfs)).toMatchObject({ follows_asset_value: false });
    expect(await prisma.invest_assets.count({ where: { accounts_account_id: etfs } })).toBe(0);
  });

  test('refuses other account types, foreign assets and assets of another account', async () => {
    const user = await createUser('rules');
    const other = await createUser('rules-other');
    const checking = await createAccount(user, 'Checking', 'CHEAC');
    const first = await createAccount(user, 'First');
    const second = await createAccount(user, 'Second');
    const mine = await createAsset(user, 'Mine', 100n);
    const foreign = await createAsset(other, 'Foreign', 100n);

    await expect(
      AccountAssetValueService.saveAssetLinks(user, checking, { follows_asset_value: true })
    ).rejects.toMatchObject({ code: 400 });
    await expect(
      AccountAssetValueService.saveAssetLinks(user, first, {
        follows_asset_value: true,
        asset_ids: [foreign],
      })
    ).rejects.toMatchObject({ code: 401 });
    await AccountAssetValueService.saveAssetLinks(user, first, {
      follows_asset_value: true,
      asset_ids: [mine],
    });
    await expect(
      AccountAssetValueService.saveAssetLinks(user, second, {
        follows_asset_value: true,
        asset_ids: [mine],
      })
    ).rejects.toMatchObject({ code: 400 });
    // Another user's account can't be linked or read
    await expect(
      AccountAssetValueService.saveAssetLinks(other, first, { follows_asset_value: false })
    ).rejects.toMatchObject({ code: 401 });
    await expect(AccountAssetValueService.getAccountAssetValue(other, first)).rejects.toMatchObject(
      { code: 401 }
    );
  });

  test('deleting an account keeps its assets, without the link', async () => {
    const user = await createUser('delete');
    const account = await createAccount(user, 'ETFs');
    const asset = await createAsset(user, 'VWCE', 100n);
    await AccountAssetValueService.saveAssetLinks(user, account, {
      follows_asset_value: true,
      asset_ids: [asset],
    });
    await AccountService.deleteAccount(user, account);
    expect(await prisma.invest_assets.findUnique({ where: { asset_id: asset } })).toMatchObject({
      accounts_account_id: null,
    });

    // Deleting all user data works with linked assets too
    const second = await createAccount(user, 'Again');
    await AccountAssetValueService.saveAssetLinks(user, second, {
      follows_asset_value: true,
      asset_ids: [asset],
    });
    await UserService.deleteAllUserData(user);
    expect(await prisma.accounts.count({ where: { users_user_id: user } })).toBe(0);
  });
});

describe('the Market changes category', () => {
  test('is created once, even when requests race, and can be renamed but not deleted', async () => {
    const user = await createUser('category');
    // A category of the user's own already has the name
    await prisma.categories.create({
      data: { name: NAME, type: 'M', users_user_id: user, exclude_from_budgets: 0 },
    });
    const created = await Promise.all(
      [1, 2, 3].map(() => AccountAssetValueService.ensureMarketChangesCategory(user, NAME))
    );
    expect(new Set(created.map((c) => c.category_id.toString())).size).toBe(1);
    expect(created[0]).toMatchObject({
      name: `${NAME} (2)`,
      system_key: MYFIN.CATEGORY_SYSTEM_KEYS.MARKET_CHANGES,
      exclude_from_budgets: 1,
    });

    await CategoryService.updateCategory(user, created[0].category_id, {
      name: 'Valorizações',
      exclude_from_budgets: 0,
    });
    const renamed = await AccountAssetValueService.getMarketChangesCategory(user);
    expect(renamed).toMatchObject({ name: 'Valorizações', exclude_from_budgets: 1 });
    await expect(
      CategoryService.deleteCategory(user, Number(created[0].category_id))
    ).rejects.toMatchObject({ code: 400 });
    expect(await AccountAssetValueService.getMarketChangesCategory(user)).not.toBeNull();
  });
});

describe('updating an account to its assets value', () => {
  test('adds the difference once, and refuses a changed or zero difference', async () => {
    const user = await createUser('update');
    const other = await createUser('update-other');
    const etfs = await createAccount(user, 'ETFs');
    await addTrx(user, etfs, 1000000n);
    const asset = await createAsset(user, 'VWCE', 1035000n);
    await AccountAssetValueService.saveAssetLinks(user, etfs, {
      follows_asset_value: true,
      asset_ids: [asset],
    });
    const input = {
      expected_difference: 350,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'Value update',
    };

    await expect(
      AccountAssetValueService.updateToAssetValue(
        user,
        etfs,
        { ...input, expected_difference: 300 },
        NAME
      )
    ).rejects.toMatchObject({ code: 409 });
    await expect(
      AccountAssetValueService.updateToAssetValue(other, etfs, input, NAME)
    ).rejects.toMatchObject({ code: 401 });

    const trx = await AccountAssetValueService.updateToAssetValue(user, etfs, input, NAME);
    const category = await AccountAssetValueService.getMarketChangesCategory(user);
    expect(trx).toMatchObject({
      type: 'I',
      amount: 35000n,
      accounts_account_to_id: etfs,
      categories_category_id: category.category_id,
    });
    expect(await AccountAssetValueService.getAccountAssetValue(user, etfs)).toMatchObject({
      balance: 10350,
      asset_value_difference: 0,
    });
    // The same confirmation sent twice adds nothing more
    await expect(
      AccountAssetValueService.updateToAssetValue(user, etfs, input, NAME)
    ).rejects.toMatchObject({ code: 400 });

    // A loss becomes an expense
    await prisma.invest_asset_evo_snapshot.updateMany({
      where: { invest_assets_asset_id: asset },
      data: { current_value: 1023000n },
    });
    const loss = await AccountAssetValueService.updateToAssetValue(
      user,
      etfs,
      { ...input, expected_difference: -120 },
      NAME
    );
    expect(loss).toMatchObject({ type: 'E', amount: 12000n, accounts_account_from_id: etfs });
    expect(
      (await prisma.accounts.findUnique({ where: { account_id: etfs } })).current_balance
    ).toBe(1023000n);
  });
});

describe('older updates', () => {
  test('lists one account’s income and expenses and moves the chosen ones', async () => {
    const user = await createUser('older');
    const other = await createUser('older-other');
    const etfs = await createAccount(user, 'ETFs');
    const crypto = await createAccount(user, 'Crypto');
    const foreignAccount = await createAccount(other, 'Foreign');
    const valuation = await prisma.categories.create({
      data: { name: 'Valorização', type: 'M', users_user_id: user, exclude_from_budgets: 0 },
    });
    const gain = await addTrx(user, etfs, 5000n, valuation.category_id, 'Valorização ETF');
    const loss = await addTrx(user, etfs, -2000n, valuation.category_id, 'Valorização ETF');
    await addTrx(user, etfs, 9000n, undefined, 'Dividend');
    const cryptoGain = await addTrx(user, crypto, 3000n, valuation.category_id, 'Valorização');
    const foreignTrx = await addTrx(other, foreignAccount, 100n, undefined, 'Valorização');

    const found = await AccountAssetValueService.getOlderUpdates(user, etfs, {
      category_id: valuation.category_id,
      description: 'valoriz',
    });
    expect(found.map((row) => row.transaction_id).sort()).toEqual([gain, loss].sort());
    expect(found.find((row) => row.transaction_id === loss).amount).toBe(-20);
    await expect(AccountAssetValueService.getOlderUpdates(other, etfs, {})).rejects.toMatchObject({
      code: 401,
    });

    // A transaction of another account or another user rejects the whole move
    for (const ids of [
      [gain, cryptoGain],
      [gain, foreignTrx],
    ]) {
      await expect(
        AccountAssetValueService.moveOlderUpdates(user, etfs, ids, NAME)
      ).rejects.toMatchObject({ code: 401 });
    }
    expect(
      (await prisma.transactions.findUnique({ where: { transaction_id: gain } }))
        .categories_category_id
    ).toBe(valuation.category_id);

    expect(await AccountAssetValueService.moveOlderUpdates(user, etfs, [gain, loss], NAME)).toEqual(
      {
        moved: 2,
      }
    );
    expect(
      await AccountAssetValueService.getOlderUpdates(user, etfs, { description: 'Valoriz' })
    ).toEqual([]);
    expect(
      (await prisma.accounts.findUnique({ where: { account_id: etfs } })).current_balance
    ).toBe(12000n);
  });
});

describe('totals leave Market changes out', () => {
  test('income, expenses, budgets and Year by Year skip them, transfers and balances keep them', async () => {
    const user = await createUser('totals');
    const checking = await createAccount(user, 'Checking', 'CHEAC');
    const etfs = await createAccount(user, 'ETFs');
    const market = await AccountAssetValueService.ensureMarketChangesCategory(user, NAME);
    const entity = await prisma.entities.create({ data: { name: 'Broker', users_user_id: user } });
    const salary = await prisma.categories.create({
      data: { name: 'Salary', type: 'M', users_user_id: user, exclude_from_budgets: 0 },
    });
    const { month, year } = now();
    const date = DateTimeUtils.getCurrentUnixTimestamp();

    await addTrx(user, checking, 200000n, salary.category_id);
    // A gain of 300 and a loss of 50, both in Market changes
    await addTrx(user, etfs, 30000n, market.category_id);
    await addTrx(user, etfs, -5000n, market.category_id);
    await prisma.transactions.updateMany({
      where: { categories_category_id: market.category_id },
      data: { entities_entity_id: entity.entity_id },
    });
    // Money moved into the account counts as money added to investments, whatever its category
    await prisma.transactions.create({
      data: {
        type: 'T',
        amount: 50000n,
        date_timestamp: BigInt(date),
        accounts_account_from_id: checking,
        accounts_account_to_id: etfs,
        categories_category_id: market.category_id,
      },
    });
    for (const accountId of [checking, etfs]) {
      const balance = await AccountService.recalculateBalanceForAccountIncrementally(accountId, 1);
      await AccountService.setNewAccountBalance(user, accountId, balance);
    }

    const marketAmounts = await CategoryService.getAmountForCategoryInMonth(
      market.category_id,
      month,
      year
    );
    expect(Number(marketAmounts.category_balance_credit ?? 0)).toBe(0);
    expect(Number(marketAmounts.category_balance_debit ?? 0)).toBe(0);
    const entityAmounts = await EntityService.getAmountForEntityInMonth(
      entity.entity_id,
      month,
      year,
      true,
      undefined,
      user
    );
    expect(Number(entityAmounts.entity_balance_credit ?? 0)).toBe(0);

    const { allocation, categories } = await StatsService.getYearByYearIncomeExpenseDistribution(
      user,
      year
    );
    expect(allocation).toMatchObject({
      income: { net: 2000 },
      spending: { net: 0 },
      investments: { net: 500 },
      remaining: 1500,
      market_changes: 250,
    });
    expect(categories.map((category) => category.category_id)).not.toContain(market.category_id);
    const compared = (await compareYearAllocations(user)).find((row) => row.year === year);
    expect(compared).toMatchObject({ income: 2000, investments: 500, remaining: 1500 });
    // The investments drill-down lists only the transfer, not the market changes
    const drillDown = await getAllocationTransactions(user, {
      kind: 'investments',
      year,
      page: 0,
      page_size: 10,
      direction: 'all',
    });
    expect(drillDown).toMatchObject({ count: 1, total: 500 });
    expect(drillDown.results.map((row) => row.type)).toEqual(['T']);

    // Budgets don't list the category, and the dashboard's month total skips it
    const budgetCategories = await BudgetService.getAllCategoriesForUser(user, 0n);
    expect(budgetCategories.map((category) => category.category_id)).not.toContain(
      market.category_id
    );
    const [monthByMonth] = await StatsService.getMonthByMonthData(user, 1);
    expect(monthByMonth.balance_value).toBe(2000);

    // Balances and net worth still count them
    expect(
      (await prisma.accounts.findUnique({ where: { account_id: etfs } })).current_balance
    ).toBe(75000n);
  });
});
