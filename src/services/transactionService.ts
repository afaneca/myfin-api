import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import Logger from '../utils/Logger.js';
import ConvertUtils from '../utils/convertUtils.js';
import AccountService from './accountService.js';
import CategoryService from './categoryService.js';
import EntityService from './entityService.js';
import RuleService from './ruleService.js';
import TagService, { Tag } from './tagService.js';
import UserService from './userService.js';

const getTransactionsForUser = async (
  userId: bigint,
  trxLimit: number
) => prisma.$queryRaw`SELECT transaction_id,
                             transactions.date_timestamp,
                             (transactions.amount / 100) as amount,
                             transactions.type,
                             transactions.is_essential,
                             transactions.description,
                             entities.entity_id,
                             entities.name               as entity_name,
                             categories_category_id,
                             categories.name             as category_name,
                             accounts_account_from_id,
                             acc_to.name                 as account_to_name,
                             accounts_account_to_id,
                             acc_from.name               as account_from_name
                      FROM transactions
                             LEFT JOIN accounts ON accounts.account_id = transactions.accounts_account_from_id
                             LEFT JOIN categories
                                       ON categories.category_id = transactions.categories_category_id
                             LEFT JOIN entities ON entities.entity_id = transactions.entities_entity_id
                             LEFT JOIN accounts acc_to
                                       ON acc_to.account_id = transactions.accounts_account_to_id
                             LEFT JOIN accounts acc_from
                                       ON acc_from.account_id = transactions.accounts_account_from_id
                      WHERE acc_to.users_user_id = ${userId}
                         OR acc_from.users_user_id = ${userId}
                      GROUP BY transaction_id
                      ORDER BY transactions.date_timestamp DESC
                      LIMIT ${trxLimit}`;

const doesTransactionBelongToUser = async (
  userId: bigint,
  transactionId: bigint,
  dbClient = prisma
) => {
  // Get the transaction
  const trx = await dbClient.transactions.findFirst({
    where: {
      transaction_id: transactionId,
    },
  });
  if (!trx) return false;
  // Same rule as deleting a transaction: either of its accounts must belong to the user.
  const accountIds = [trx.accounts_account_from_id, trx.accounts_account_to_id].filter(
    (accountId) => accountId != null
  );
  if (accountIds.length === 0) return false;
  const result = await dbClient.accounts.findFirst({
    where: {
      account_id: { in: accountIds },
      users_user_id: userId,
    },
    select: { account_id: true },
  });

  return result !== null;
};

const getAllTagsForTransaction = async (
  userId: bigint,
  transactionId: bigint,
  dbClient = undefined
) =>
  performDatabaseRequest(async (prismaTx) => {
    // Make sure transaction belongs to user
    const transactionBelongsToUser = await doesTransactionBelongToUser(
      userId,
      transactionId,
      prismaTx
    );
    if (!transactionBelongsToUser) {
      throw APIError.notAuthorized();
    }

    const tags = await prismaTx.transaction_has_tags.findMany({
      where: {
        transactions_transaction_id: transactionId,
      },
      select: {
        tags: true,
      },
    });

    let tagsData = [];
    if (Array.isArray(tags)) {
      tagsData = tags.map((tag) => tag.tags);
    }

    return tagsData;
  }, dbClient);

const getFilteredTransactionsByForUser = async (
  userId: bigint,
  page: number,
  pageSize: number,
  searchQuery: string,
  month?: number,
  year?: number
) => {
  const query = `%${searchQuery}%`;
  const offsetValue = page * pageSize;
  const monthStart =
    month !== undefined && year !== undefined
      ? DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1))
      : null;
  const monthEnd =
    month !== undefined && year !== undefined
      ? DateTimeUtils.getUnixTimestampFromDate(new Date(year, month, 1))
      : null;

  // main query for list of results (limited by pageSize and offsetValue)
  const mainQuery = prisma.$queryRaw`SELECT transaction_id,
                                            transactions.is_essential,
                                            transactions.date_timestamp,
                                            (transactions.amount / 100) as amount,
                                            transactions.type,
                                            transactions.description,
                                            entities.entity_id,
                                            entities.name               as entity_name,
                                            categories_category_id,
                                            categories.name             as category_name,
                                            categories.icon_key         as category_icon_key,
                                            accounts_account_from_id,
                                            acc_to.name                 as account_to_name,
                                            accounts_account_to_id,
                                            acc_from.name               as account_from_name,
                                            GROUP_CONCAT(tags.name) as tag_names
                                     FROM transactions
                                            LEFT JOIN accounts ON accounts.account_id = transactions.accounts_account_from_id
                                            LEFT JOIN categories
                                                      ON categories.category_id = transactions.categories_category_id
                                            LEFT JOIN entities ON entities.entity_id = transactions.entities_entity_id
                                            LEFT JOIN accounts acc_to
                                                      ON acc_to.account_id = transactions.accounts_account_to_id
                                            LEFT JOIN accounts acc_from
                                                      ON acc_from.account_id = transactions.accounts_account_from_id
                                            LEFT JOIN transaction_has_tags ON transaction_has_tags.transactions_transaction_id = transactions.transaction_id
                                            LEFT JOIN tags ON tags.tag_id = transaction_has_tags.tags_tag_id
                                     WHERE (acc_to.users_user_id = ${userId} OR acc_from.users_user_id = ${userId})
                                       AND (${monthStart} IS NULL OR (transactions.date_timestamp >= ${monthStart}
                                            AND transactions.date_timestamp < ${monthEnd}))
                                       AND (transactions.description LIKE
                                            ${query} OR
                                            acc_from.name LIKE ${query}
                                       OR acc_to.name LIKE ${query}
                                       OR (amount / 100) LIKE ${query}
                                       OR entities.name LIKE ${query}
                                       OR categories.name LIKE ${query}
                                       OR tags.name LIKE ${query})
                                     GROUP BY transaction_id
                                     ORDER BY transactions.date_timestamp DESC, transactions.transaction_id DESC
                                     LIMIT ${pageSize} OFFSET ${offsetValue}`;

  // count of total of filtered results
  const countQuery = prisma.$queryRaw`SELECT count(*) as 'count'
                                      FROM (SELECT transactions.date_timestamp, GROUP_CONCAT(tags.name) as tag_names
                                            from transactions
                                                   LEFT JOIN accounts ON accounts.account_id = transactions.accounts_account_from_id
                                                   LEFT JOIN categories
                                                             ON categories.category_id = transactions.categories_category_id
                                                   LEFT JOIN entities ON entities.entity_id = transactions.entities_entity_id
                                                   LEFT JOIN accounts acc_to
                                                             ON acc_to.account_id = transactions.accounts_account_to_id
                                                   LEFT JOIN accounts acc_from
                                                             ON acc_from.account_id = transactions.accounts_account_from_id
                                                   LEFT JOIN transaction_has_tags ON transaction_has_tags.transactions_transaction_id = transactions.transaction_id
                                                   LEFT JOIN tags ON tags.tag_id = transaction_has_tags.tags_tag_id          
                                            WHERE (acc_to.users_user_id = ${userId} OR acc_from.users_user_id = ${userId})
                                              AND (${monthStart} IS NULL OR (transactions.date_timestamp >= ${monthStart}
                                                   AND transactions.date_timestamp < ${monthEnd}))
                                              AND (transactions.description LIKE
                                                   ${query} OR
                                                   acc_from.name LIKE ${query}
                                              OR acc_to.name LIKE ${query}
                                              OR (amount / 100) LIKE ${query}
                                              OR entities.name LIKE ${query}
                                              OR categories.name LIKE
                                                 ${query}
                                              OR tags.name LIKE ${query})
                                            GROUP BY transaction_id) trx`;

  const totalCountQuery = prisma.$queryRaw`SELECT count(*) as 'count'
                                           FROM (SELECT transactions.date_timestamp
                                                 from transactions
                                                        LEFT JOIN accounts ON accounts.account_id = transactions.accounts_account_from_id
                                                        LEFT JOIN categories
                                                                  ON categories.category_id = transactions.categories_category_id
                                                        LEFT JOIN entities ON entities.entity_id = transactions.entities_entity_id
                                                        LEFT JOIN accounts acc_to
                                                                  ON acc_to.account_id = transactions.accounts_account_to_id
                                                        LEFT JOIN accounts acc_from
                                                                  ON acc_from.account_id = transactions.accounts_account_from_id
                                                 WHERE (acc_to.users_user_id = ${userId} OR acc_from.users_user_id = ${userId})
                                                 GROUP BY transaction_id) trx`;

  const [mainQueryResult, countQueryResult, totalCountQueryResult] = await prisma.$transaction([
    mainQuery,
    countQuery,
    totalCountQuery,
  ]);

  // Attach associated tags to transaction
  const promises = [];

  if (Array.isArray(mainQueryResult)) {
    for (const trx of mainQueryResult) {
      trx.tags = await getAllTagsForTransaction(userId, trx.transaction_id);
    }
  }

  await Promise.all(promises);

  return {
    results: mainQueryResult,
    filtered_count: countQueryResult[0].count,
    total_count: totalCountQueryResult[0].count,
  };
};
const createTransactionStep0 = async (userId: bigint, dbClient = undefined) => {
  const [entities, categories, accounts, tags] = await performDatabaseRequest(async (_) => {
    const ents = await EntityService.getAllEntitiesForUser(userId);
    const cats = await CategoryService.getAllCategoriesForUser(userId);
    const accs = await AccountService.getActiveAccountsForUser(userId);
    const tags = await TagService.getAllTagsForUser(userId);

    return [ents, cats, accs, tags];
  }, dbClient);

  return {
    entities: entities,
    categories: categories,
    accounts: accounts,
    tags: tags,
  };
};

export type CreateTransactionType = {
  amount: number;
  type: string;
  description: string;
  entity_id?: bigint;
  account_from_id?: bigint;
  account_to_id?: bigint;
  category_id?: bigint;
  date_timestamp: number;
  is_essential: boolean;
  tags?: Array<string>;
};

/**
 * Throws if any of the given accounts (ignoring empty ones) does not belong to the user.
 */
const assertAccountsBelongToUser = async (
  userId: bigint,
  accountIds: Array<bigint | number | null | undefined>,
  dbClient = prisma
) => {
  for (const accountId of accountIds) {
    if (accountId == null) continue;
    if (!(await AccountService.doesAccountBelongToUser(userId, BigInt(accountId), dbClient))) {
      throw APIError.notAuthorized();
    }
  }
};

/**
 * Throws if any of the given categories or entities (ignoring empty ones) does not belong to the user.
 */
const assertCategoriesAndEntitiesBelongToUser = async (
  userId: bigint,
  categoryIds: Array<bigint | number | null | undefined>,
  entityIds: Array<bigint | number | null | undefined>,
  dbClient = prisma
) => {
  for (const categoryId of categoryIds) {
    if (categoryId == null) continue;
    const category = await dbClient.categories.findFirst({
      where: { category_id: BigInt(categoryId), users_user_id: userId },
      select: { category_id: true },
    });
    if (!category) throw APIError.notAuthorized();
  }
  for (const entityId of entityIds) {
    if (entityId == null) continue;
    const entity = await dbClient.entities.findFirst({
      where: { entity_id: BigInt(entityId), users_user_id: userId },
      select: { entity_id: true },
    });
    if (!entity) throw APIError.notAuthorized();
  }
};

/**
 * Throws if the type isn't expense, income or transfer, or if its accounts don't fit it. An expense
 * keeps only its source account and an income only its destination account.
 */
const checkTypeAndAccounts = <T extends bigint | number | null | undefined>(
  type: string,
  accountFromId: T,
  accountToId: T
) => {
  const validTypes: string[] = [
    MYFIN.TRX_TYPES.EXPENSE,
    MYFIN.TRX_TYPES.INCOME,
    MYFIN.TRX_TYPES.TRANSFER,
  ];
  if (!validTypes.includes(type)) {
    throw APIError.badRequest('The transaction type must be E, I or T.');
  }
  const accounts = {
    accountFromId: type === MYFIN.TRX_TYPES.INCOME ? undefined : accountFromId,
    accountToId: type === MYFIN.TRX_TYPES.EXPENSE ? undefined : accountToId,
  };
  const problem = accountProblem(type, accounts.accountFromId, accounts.accountToId);
  if (problem) throw APIError.badRequest(problem);
  return accounts;
};

const createTransaction = async (
  userId: bigint,
  trx: CreateTransactionType,
  dbClient = undefined
) => {
  //Logger.addStringifiedLog(trx);
  // Every account sent must belong to the user, also one the type doesn't use
  const sentAccountIds = [trx.account_from_id, trx.account_to_id];
  const { accountFromId, accountToId } = checkTypeAndAccounts(
    trx.type,
    trx.account_from_id,
    trx.account_to_id
  );
  trx.account_from_id = accountFromId;
  trx.account_to_id = accountToId;
  trx.amount = ConvertUtils.convertFloatToBigInteger(trx.amount);
  return performDatabaseRequest(async (prismaTx) => {
    // Make sure account(s), category and entity belong to user
    await assertAccountsBelongToUser(userId, sentAccountIds, prismaTx);
    await assertCategoriesAndEntitiesBelongToUser(
      userId,
      [trx.category_id],
      [trx.entity_id],
      prismaTx
    );

    // Add transaction
    const addedTrx = await prismaTx.transactions.create({
      data: {
        date_timestamp: trx.date_timestamp,
        amount: trx.amount,
        type: trx.type,
        description: trx.description,
        entities_entity_id: trx.entity_id,
        accounts_account_from_id: trx.account_from_id,
        accounts_account_to_id: trx.account_to_id,
        categories_category_id: trx.category_id,
        is_essential: trx.is_essential,
      },
    });

    // Set last update timestamp
    await UserService.setupLastUpdateTimestamp(
      userId,
      DateTimeUtils.getCurrentUnixTimestamp(),
      prismaTx
    );

    // Associate tags with transaction
    await Promise.all(
      trx.tags?.map(async (tagName) => {
        const tag = await TagService.addTagToTransactionByName(
          userId,
          addedTrx.transaction_id,
          tagName,
          true,
          prismaTx
        );
        return tag;
      }) || []
    );

    let newBalance;
    switch (trx.type) {
      case MYFIN.TRX_TYPES.INCOME:
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          trx.account_to_id,
          trx.date_timestamp - 1,
          prismaTx
        );
        await AccountService.setNewAccountBalance(userId, trx.account_to_id, newBalance, prismaTx);
        break;
      case MYFIN.TRX_TYPES.EXPENSE:
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          trx.account_from_id,
          trx.date_timestamp - 1,
          prismaTx
        );
        await AccountService.setNewAccountBalance(
          userId,
          trx.account_from_id,
          newBalance,
          prismaTx
        );
        break;
      case MYFIN.TRX_TYPES.TRANSFER:
      default:
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          trx.account_to_id,
          trx.date_timestamp - 1,
          prismaTx
        );
        await AccountService.setNewAccountBalance(userId, trx.account_to_id, newBalance, prismaTx);
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          trx.account_from_id,
          trx.date_timestamp - 1,
          prismaTx
        );
        await AccountService.setNewAccountBalance(
          userId,
          trx.account_from_id,
          newBalance,
          prismaTx
        );
        break;
    }

    return addedTrx;
  }, dbClient);
};

/**
 * Each row recalculates account balances, so a long import can take longer than Prisma's default
 * 5 second limit for an interactive transaction.
 */
export const BULK_IMPORT_TRANSACTION_CONFIG = { maxWait: 10_000, timeout: 120_000 };

const createTransactionsInBulk = async (
  userId: bigint,
  trxList: Array<CreateTransactionType>,
  dbClient = undefined
) =>
  performDatabaseRequest(async (prismaTx) => {
    const createdIds: Array<bigint> = [];
    for (const trx of trxList) {
      if (
        !trx.date_timestamp ||
        !trx.amount ||
        !trx.type ||
        (!trx.account_from_id && !trx.account_to_id)
      ) {
        continue;
      }

      // createTransaction rejects accounts, categories and entities that don't belong to the user
      const added = await createTransaction(userId, trx, prismaTx);
      createdIds.push(added.transaction_id);
    }

    return createdIds;
  }, dbClient, BULK_IMPORT_TRANSACTION_CONFIG);

const deleteTransaction = async (userId: bigint, transactionId: number, dbClient = undefined) => {
  await performDatabaseRequest(async (prismaTx) => {
    const trx = await prismaTx.transactions
      .findUniqueOrThrow({
        where: {
          transaction_id: transactionId,
        },
      })
      .catch((err) => {
        throw APIError.notFound(`Transaction could not be found.`);
      });

    const oldTimestamp = trx.date_timestamp;
    const oldType = trx.type;
    const oldAccountTo = trx.accounts_account_to_id;
    const oldAccountFrom = trx.accounts_account_from_id;
    Logger.addStringifiedLog(trx);
    // Make sure account belongs to user
    const accountsCount = await prismaTx.accounts.count({
      where: {
        // @ts-expect-error expected
        account_id: { in: [oldAccountTo || -1, oldAccountFrom || -1] },
        users_user_id: userId,
      },
    });
    if (accountsCount === 0) {
      throw APIError.notFound(`Account could not be found.`);
    }

    // Delete trx references from transaction_has_tags
    await prismaTx.transaction_has_tags.deleteMany({
      where: {
        transactions_transaction_id: transactionId,
      },
    });

    // Delete transaction
    await prismaTx.transactions.delete({
      where: {
        transaction_id: transactionId,
      },
    });

    await UserService.setupLastUpdateTimestamp(
      userId,
      DateTimeUtils.getCurrentUnixTimestamp(),
      prismaTx
    );

    // Rollback the effect of oldAmount
    let newBalance;
    switch (oldType) {
      case MYFIN.TRX_TYPES.INCOME:
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          oldAccountTo,
          oldTimestamp - 1n,
          prismaTx
        );
        await AccountService.setNewAccountBalance(userId, oldAccountTo, newBalance, prismaTx);
        break;
      case MYFIN.TRX_TYPES.EXPENSE:
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          oldAccountFrom,
          oldTimestamp - 1n,
          prismaTx
        );
        await AccountService.setNewAccountBalance(userId, oldAccountFrom, newBalance, prismaTx);
        break;
      case MYFIN.TRX_TYPES.TRANSFER:
      default:
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          oldAccountTo,
          oldTimestamp - 1n,
          prismaTx
        );
        await AccountService.setNewAccountBalance(userId, oldAccountTo, newBalance, prismaTx);
        newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
          oldAccountFrom,
          oldTimestamp - 1n,
          prismaTx
        );
        await AccountService.setNewAccountBalance(userId, oldAccountFrom, newBalance, prismaTx);
        break;
    }
  }, undefined);
};

/**
 * An edit with a split recalculates balances twice and saves tags, which can take longer than
 * Prisma's default 5 second limit for an interactive transaction.
 */
const UPDATE_TRANSACTION_CONFIG = { maxWait: 10_000, timeout: 30_000 };

export type UpdatedTrxType = {
  new_amount: number;
  new_type: string;
  new_description: string;
  new_entity_id: bigint;
  new_account_from_id: bigint;
  new_account_to_id: bigint;
  new_category_id: bigint;
  new_date_timestamp: number;
  new_is_essential: boolean;
  transaction_id: bigint;
  /** Replaces every tag. Undefined leaves the tags as they are. */
  tags?: Array<string>;
  /* SPLIT TRX */
  is_split: boolean;
  split_amount?: number;
  split_category?: bigint;
  split_entity?: bigint;
  split_type?: string;
  split_account_from?: bigint;
  split_account_to?: bigint;
  split_description?: string;
  split_is_essential?: boolean;
  split_tags: Array<string>;
};
const updateTransaction = async (
  userId: bigint,
  updatedTrx: UpdatedTrxType,
  dbClient = undefined
) => {
  const { accountFromId, accountToId } = checkTypeAndAccounts(
    updatedTrx.new_type,
    updatedTrx.new_account_from_id,
    updatedTrx.new_account_to_id
  );
  const trx = {
    ...updatedTrx,
    ...{
      new_amount: ConvertUtils.convertFloatToBigInteger(updatedTrx.new_amount),
      new_account_from_id: accountFromId,
      new_account_to_id: accountToId,
    },
  };
  /* trx.amount = ConvertUtils.convertFloatToBigInteger(trx.amount); */
  await performDatabaseRequest(async (prismaTx) => {
    // Same response for missing and foreign transactions, so ids can't be probed
    if (!(await doesTransactionBelongToUser(userId, trx.transaction_id, prismaTx))) {
      throw APIError.notAuthorized();
    }
    const outdatedTrx = await prismaTx.transactions.findUniqueOrThrow({
      where: { transaction_id: trx.transaction_id },
    });

    const oldType = outdatedTrx.type;
    const oldTimestamp = outdatedTrx.date_timestamp;
    const oldAccountTo = outdatedTrx.accounts_account_to_id;
    const oldAccountFrom = outdatedTrx.accounts_account_from_id;

    const affectedAccounts = new Map<bigint, number>();
    const addAffectedAccount = (
      accountId: bigint | number | null | undefined,
      timestamp: bigint | number
    ) => {
      if (!accountId) return;

      const normalizedAccountId = BigInt(accountId);
      const recalculationStart = Number(timestamp) - 1;
      const existingStart = affectedAccounts.get(normalizedAccountId);
      const earliestStart =
        existingStart === undefined
          ? recalculationStart
          : Math.min(existingStart, recalculationStart);
      affectedAccounts.set(normalizedAccountId, earliestStart);
    };

    const addAccountsForTransaction = (
      type: string,
      accountFromId: bigint | number | null | undefined,
      accountToId: bigint | number | null | undefined,
      timestamp: bigint | number
    ) => {
      if (type === MYFIN.TRX_TYPES.INCOME) {
        addAffectedAccount(accountToId, timestamp);
      } else if (type === MYFIN.TRX_TYPES.EXPENSE) {
        addAffectedAccount(accountFromId, timestamp);
      } else {
        addAffectedAccount(accountFromId, timestamp);
        addAffectedAccount(accountToId, timestamp);
      }
    };

    addAccountsForTransaction(oldType, oldAccountFrom, oldAccountTo, oldTimestamp);
    addAccountsForTransaction(
      trx.new_type,
      trx.new_account_from_id,
      trx.new_account_to_id,
      trx.new_date_timestamp
    );

    // Make sure account(s), category and entity belong to user
    await assertAccountsBelongToUser(
      userId,
      [
        updatedTrx.new_account_from_id,
        updatedTrx.new_account_to_id,
        trx.split_account_from,
        trx.split_account_to,
      ],
      prismaTx
    );
    await assertCategoriesAndEntitiesBelongToUser(
      userId,
      [trx.new_category_id, trx.split_category],
      [trx.new_entity_id, trx.split_entity],
      prismaTx
    );

    Logger.addStringifiedLog(trx);

    await prismaTx.transactions.update({
      where: { transaction_id: trx.transaction_id },
      data: {
        date_timestamp: trx.new_date_timestamp,
        amount: trx.new_amount,
        type: trx.new_type,
        description: trx.new_description,
        entities_entity_id: trx.new_entity_id ?? null,
        accounts_account_from_id: trx.new_account_from_id ?? null,
        accounts_account_to_id: trx.new_account_to_id ?? null,
        categories_category_id: trx.new_category_id ?? null,
        is_essential: trx.new_is_essential,
      },
    });

    await UserService.setupLastUpdateTimestamp(
      userId,
      DateTimeUtils.getCurrentUnixTimestamp(),
      prismaTx
    );

    for (const [accountId, recalculationStart] of affectedAccounts) {
      const newBalance = await AccountService.recalculateBalanceForAccountIncrementally(
        accountId,
        recalculationStart,
        prismaTx
      );
      await AccountService.setNewAccountBalance(userId, accountId, newBalance, prismaTx);
    }

    // Replace the tags. Left out (undefined), the transaction's tags stay as they are; the REST
    // route always sends a list, so only internal callers can leave them out.
    if (updatedTrx.tags !== undefined) {
      await TagService.deleteAllTagsFromTransaction(userId, updatedTrx.transaction_id, prismaTx);
    }
    if (Array.isArray(updatedTrx.tags)) {
      for (const tagName of updatedTrx.tags) {
        await TagService.addTagToTransactionByName(
          userId,
          updatedTrx.transaction_id,
          tagName,
          true,
          prismaTx
        );
      }
    }

    // SPLIT HANDLING: saved with the edit, so a failed split leaves the original as it was
    if (trx.is_split === true) {
      await createTransaction(
        userId,
        {
          date_timestamp: trx.new_date_timestamp,
          amount: trx.split_amount,
          type: trx.split_type,
          description: trx.split_description,
          entity_id: trx.split_entity,
          category_id: trx.split_category,
          account_from_id: trx.split_account_from,
          account_to_id: trx.split_account_to,
          is_essential: trx.split_is_essential,
          tags: trx.split_tags,
        },
        prismaTx
      );
    }
  }, dbClient, UPDATE_TRANSACTION_CONFIG);
};

/** Expenses leave an account, income arrives in one, transfers need two different accounts. */
export const accountProblem = (
  type: string,
  accountFromId: number | bigint | null | undefined,
  accountToId: number | bigint | null | undefined
): string | null => {
  if (type === MYFIN.TRX_TYPES.EXPENSE && !accountFromId)
    return 'An expense needs account_from_id.';
  if (type === MYFIN.TRX_TYPES.INCOME && !accountToId) return 'An income needs account_to_id.';
  if (type === MYFIN.TRX_TYPES.TRANSFER) {
    if (!accountFromId || !accountToId) {
      return 'A transfer needs both account_from_id and account_to_id.';
    }
    if (BigInt(accountFromId) === BigInt(accountToId)) {
      return 'A transfer needs two different accounts.';
    }
  }
  return null;
};

/** The fields to change. Left out, a field keeps its value; null clears it. */
export type TransactionPatch = {
  type?: string;
  amount?: number;
  date_timestamp?: number;
  description?: string;
  account_from_id?: bigint | null;
  account_to_id?: bigint | null;
  category_id?: bigint | null;
  entity_id?: bigint | null;
  is_essential?: boolean;
  /** Replaces every tag. */
  tags?: Array<string>;
};

const keep = <T>(value: T | undefined, current: T) => (value === undefined ? current : value);

/** Reads a transaction with the names of its category, entity, accounts and tags. */
export const TRANSACTION_WITH_NAMES = {
  categories: { select: { name: true } },
  entities: { select: { name: true } },
  accounts_transactions_accounts_account_from_idToaccounts: { select: { name: true } },
  accounts_transactions_accounts_account_to_idToaccounts: { select: { name: true } },
  transaction_has_tags: { include: { tags: { select: { tag_id: true, name: true } } } },
} as const;

/**
 * Changes some fields of a transaction and keeps the rest. The row is locked while the fields are
 * merged, so an edit saved elsewhere at the same time is never overwritten with stale values.
 * Changing the type to expense clears the destination account, and to income the source account.
 * Returns the transaction just before and just after this change, both read under the lock.
 */
const patchTransaction = async (userId: bigint, transactionId: bigint, patch: TransactionPatch) =>
  prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT transaction_id FROM transactions WHERE transaction_id = ${transactionId} FOR UPDATE`;
      if (!(await doesTransactionBelongToUser(userId, transactionId, tx as never))) {
        throw APIError.notFound('Transaction could not be found.');
      }
      const current = await tx.transactions.findUniqueOrThrow({
        where: { transaction_id: transactionId },
        include: TRANSACTION_WITH_NAMES,
      });
      const type = keep(patch.type, current.type);
      let accountFromId = keep(patch.account_from_id, current.accounts_account_from_id);
      let accountToId = keep(patch.account_to_id, current.accounts_account_to_id);
      if (type === MYFIN.TRX_TYPES.EXPENSE) accountToId = null;
      if (type === MYFIN.TRX_TYPES.INCOME) accountFromId = null;
      const problem = accountProblem(type, accountFromId, accountToId);
      if (problem) throw APIError.badRequest(problem);

      await updateTransaction(
        userId,
        {
          transaction_id: transactionId,
          new_type: type,
          new_amount: keep(patch.amount, Number(current.amount) / 100),
          new_date_timestamp: keep(patch.date_timestamp, Number(current.date_timestamp)),
          new_description: keep(patch.description, current.description ?? ''),
          new_account_from_id: accountFromId ?? undefined,
          new_account_to_id: accountToId ?? undefined,
          new_category_id: keep(patch.category_id, current.categories_category_id) ?? undefined,
          new_entity_id: keep(patch.entity_id, current.entities_entity_id) ?? undefined,
          new_is_essential: keep(patch.is_essential, current.is_essential),
          // Left out, the tags aren't rewritten, so a tag change made elsewhere is kept
          tags: patch.tags,
          is_split: false,
          split_tags: [],
        },
        tx as never
      );
      const after = await tx.transactions.findUniqueOrThrow({
        where: { transaction_id: transactionId },
        include: TRANSACTION_WITH_NAMES,
      });
      return { before: current, after };
    },
    { timeout: 30_000 }
  );

const getAllTransactionsForUserInCategoryAndInMonth = async (
  userId: bigint,
  month: number,
  year: number,
  catId: bigint,
  type: string,
  dbClient = prisma
) => {
  const nextMonth = month < 12 ? month + 1 : 1;
  const nextMonthsYear = month < 12 ? year : year + 1;
  const maxDate = new Date(nextMonthsYear, nextMonth - 1, 1);
  const minDate = new Date(year, month - 1, 1);
  Logger.addLog(`min date: ${DateTimeUtils.getUnixTimestampFromDate(minDate)}`);
  Logger.addLog(`max date: ${DateTimeUtils.getUnixTimestampFromDate(maxDate)}`);
  return dbClient.$queryRaw`SELECT transaction_id,
                                   transactions.date_timestamp,
                                   transactions.is_essential,
                                   (transactions.amount / 100) as amount,
                                   transactions.type,
                                   transactions.description,
                                   entities.entity_id,
                                   entities.name               as entity_name,
                                   categories_category_id,
                                   categories.name             as category_name,
                                   accounts_account_from_id,
                                   acc_to.name                 as account_to_name,
                                   accounts_account_to_id,
                                   acc_from.name               as account_from_name
                            FROM transactions
                                   LEFT JOIN accounts ON accounts.account_id = transactions.accounts_account_from_id
                                   LEFT JOIN categories
                                             ON categories.category_id = transactions.categories_category_id
                                   LEFT JOIN entities ON entities.entity_id = transactions.entities_entity_id
                                   LEFT JOIN accounts acc_to
                                             ON acc_to.account_id = transactions.accounts_account_to_id
                                   LEFT JOIN accounts acc_from
                                             ON acc_from.account_id = transactions.accounts_account_from_id
                            WHERE (acc_to.users_user_id = ${userId}
                              OR acc_from.users_user_id = ${userId})
                              AND categories.category_id = ${catId == -1n ? ' NULL ' : ` ${catId} `}
                              AND (transactions.type = ${type}
                              OR transactions.type = 'T')
                              AND transactions.date_timestamp >= ${DateTimeUtils.getUnixTimestampFromDate(
                                minDate
                              )}
                              AND transactions.date_timestamp < ${DateTimeUtils.getUnixTimestampFromDate(
                                maxDate
                              )}
                            GROUP BY transaction_id
                            ORDER BY transactions.date_timestamp
                                DESC`;
};

const getCountOfUserTransactions = async (userId: bigint, dbClient = prisma) => {
  const rawData = await dbClient.$queryRaw`SELECT count(DISTINCT (transaction_id)) as 'count'
                                           FROM transactions
                                                  LEFT JOIN accounts ON transactions.accounts_account_from_id =
                                                                        accounts.account_id or
                                                                        transactions.accounts_account_to_id =
                                                                        accounts.account_id
                                           WHERE accounts.users_user_id = ${userId}`;
  return rawData[0].count;
};

interface RuleInstructions {
  matching_rule?: bigint;
  date?: number;
  description?: string;
  amount?: number;
  type?: string;
  selectedCategoryID?: bigint;
  selectedEntityID?: bigint;
  selectedAccountFromID?: bigint;
  selectedAccountToID?: bigint;
  isEssential?: boolean;
}

const autoCategorizeTransaction = async (
  userId: bigint,
  description: string,
  amount: number,
  type: string,
  accountsFromId?: bigint,
  accountsToId?: bigint,
  date?: number,
  entitiesCache?: Array<{ entity_id: bigint; name: string }>,
  categoriesCache?: Array<{ category_id: bigint; name: string }>,
  dbClient = undefined
): Promise<RuleInstructions> =>
  performDatabaseRequest(async (prismaTx) => {
    if (!dbClient) dbClient = prismaTx;
    const matchedRule = await RuleService.getRuleForTransaction(
      userId,
      description,
      amount,
      type,
      accountsFromId,
      accountsToId,
      MYFIN.RULES.MATCHING.IGNORE,
      MYFIN.RULES.MATCHING.IGNORE,
      entitiesCache,
      categoriesCache,
      dbClient
    );
    Logger.addLog('Rule found:');
    Logger.addStringifiedLog(matchedRule);

    return {
      matching_rule: matchedRule?.rule_id,
      date: date,
      description: description,
      amount: amount,
      type: type,
      selectedCategoryID: matchedRule?.assign_category_id,
      selectedEntityID: matchedRule?.assign_entity_id,
      selectedAccountFromID: matchedRule?.assign_account_from_id ?? accountsFromId, //(type == MYFIN.TRX_TYPES.INCOME) ? matchedRule?.assign_account_from_id : accountsFromId,
      selectedAccountToID: matchedRule?.assign_account_to_id ?? accountsToId, //(type == MYFIN.TRX_TYPES.INCOME) ? accountsToId :  matchedRule?.assign_account_to_id,//matchedRule?.assign_account_to_id || accountsToId,
      isEssential: matchedRule?.assign_is_essential,
    };
  }, dbClient) as Promise<RuleInstructions>;

interface TransactionPreRuleInstructions {
  date?: number;
  description?: string;
  amount?: number;
  type?: string;
  accounts_account_from_id?: bigint;
  accounts_account_to_id?: bigint;
}

const autoCategorizeTransactionList = async (
  userId: bigint,
  accountId: bigint,
  trxList: Array<TransactionPreRuleInstructions>,
  dbClient = undefined
) => {
  // Fetch entities and categories ONCE for all transactions to avoid N queries
  const entitiesCache = (await EntityService.getAllEntitiesForUser(
    userId,
    { entity_id: true, name: true },
    dbClient
  )) as Array<{ entity_id: bigint; name: string }>;

  const categoriesCache = (await CategoryService.getAllCategoriesForUser(
    userId,
    { category_id: true, name: true },
    dbClient
  )) as Array<{ category_id: bigint; name: string }>;

  const promises = [];
  for (const trx of trxList) {
    promises.push(
      autoCategorizeTransaction(
        userId,
        trx.description,
        trx.amount,
        trx.type,
        trx.type == MYFIN.TRX_TYPES.INCOME ? null : accountId,
        trx.type != MYFIN.TRX_TYPES.INCOME ? null : accountId,
        trx.date,
        entitiesCache,
        categoriesCache,
        dbClient
      )
    );
  }

  return Promise.all(promises);
};

const getYearOfFirstTransactionForUser = async (
  userId: bigint,
  dbClient = prisma
): Promise<number> => {
  const result = await dbClient.$queryRaw`SELECT YEAR(FROM_UNIXTIME(date_timestamp)) as 'year'
                                          FROM transactions
                                                 LEFT JOIN accounts account_from
                                                            ON account_from.account_id = transactions.accounts_account_from_id
                                                 LEFT JOIN accounts account_to
                                                            ON account_to.account_id = transactions.accounts_account_to_id
                                          WHERE account_from.users_user_id = ${userId}
                                             OR account_to.users_user_id = ${userId}
                                          ORDER BY date_timestamp ASC
                                          LIMIT 1`;

  return Number(result[0].year);
};

const getDateTimestampOfFirstTransactionForUser = async (
  userId: bigint,
  dbClient = prisma
): Promise<number> => {
  const result = await dbClient.$queryRaw`SELECT date_timestamp
                                          FROM transactions
                                                 LEFT JOIN accounts account_from
                                                            ON account_from.account_id = transactions.accounts_account_from_id
                                                 LEFT JOIN accounts account_to
                                                            ON account_to.account_id = transactions.accounts_account_to_id
                                          WHERE account_from.users_user_id = ${userId}
                                             OR account_to.users_user_id = ${userId}
                                          ORDER BY date_timestamp ASC
                                          LIMIT 1`;
  return result[0]?.date_timestamp ?? 0;
};

const deleteAllTransactionsFromUser = async (userId: bigint, dbClient = prisma) => {
  return dbClient.$queryRaw`DELETE transactions FROM transactions 
LEFT JOIN accounts acc_to ON acc_to.account_id = transactions.accounts_account_to_id 
LEFT JOIN accounts acc_from ON acc_from.account_id = transactions.accounts_account_from_id
WHERE acc_to.users_user_id = ${userId} OR acc_from.users_user_id = ${userId} `;
};

export default {
  getTransactionsForUser,
  getFilteredTransactionsByForUser,
  createTransactionStep0,
  createTransaction,
  deleteTransaction,
  updateTransaction,
  patchTransaction,
  getAllTransactionsForUserInCategoryAndInMonth,
  getCountOfUserTransactions,
  autoCategorizeTransaction,
  autoCategorizeTransactionList,
  createTransactionsInBulk,
  getYearOfFirstTransactionForUser,
  getDateTimestampOfFirstTransactionForUser,
  deleteAllTransactionsFromUser,
  doesTransactionBelongToUser,
};
