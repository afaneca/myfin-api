import { MYFIN } from '../consts.js';
import { Prisma } from '../generated/prisma/client.js';

/*
 * Transactions in the user's Market changes category bring an investment account's balance in
 * line with its assets' value. They count for balances and net worth, but they are not income or
 * expenses, so every sum of income or expenses leaves them out. Transfers are money moved, so a
 * transfer always counts, whatever its category.
 */

const inMarketChangesSql = (table: string) => Prisma.sql`EXISTS (
  SELECT 1
  FROM categories market_changes_category
  WHERE market_changes_category.category_id = ${Prisma.raw(`${table}.categories_category_id`)}
    AND market_changes_category.system_key = ${MYFIN.CATEGORY_SYSTEM_KEYS.MARKET_CHANGES}
)`;

/**
 * SQL condition that keeps every transaction except income and expenses in Market changes.
 * @param table - the name or alias of the transactions table in the query, such as `transactions` or `t`
 */
export const notMarketChangeSql = (table = 'transactions') =>
  Prisma.sql`(${Prisma.raw(`${table}.type`)} = ${MYFIN.TRX_TYPES.TRANSFER} OR NOT ${inMarketChangesSql(table)})`;

/** SQL condition matching only income and expenses in Market changes. */
export const isMarketChangeSql = (table = 'transactions') =>
  Prisma.sql`(${Prisma.raw(`${table}.type`)} <> ${MYFIN.TRX_TYPES.TRANSFER} AND ${inMarketChangesSql(table)})`;
