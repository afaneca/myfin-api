import { MYFIN } from '../consts.js';
import { Prisma } from '../generated/prisma/client.js';

/*
 * SQL fragments shared by the budget views that compute "actual" amounts in batch
 * (budget matrix and annual summary), so both apply the same rules:
 * - debit = expenses + transfers into accounts excluded from budgets
 * - only transactions touching one of the user's accounts
 * - movements in investment accounts (non-transfers) are subtracted separately
 */

export const budgetCreditSql = () => Prisma.sql`transactions.type = ${MYFIN.TRX_TYPES.INCOME}`;

export const budgetDebitSql = (
  userId: bigint
) => Prisma.sql`transactions.type = ${MYFIN.TRX_TYPES.EXPENSE}
                  OR (
                    transactions.type = ${MYFIN.TRX_TYPES.TRANSFER}
                    AND EXISTS (
                      SELECT 1
                      FROM accounts excluded_accounts
                      WHERE excluded_accounts.account_id = transactions.accounts_account_to_id
                        AND excluded_accounts.users_user_id = ${userId}
                        AND excluded_accounts.exclude_from_budgets = TRUE
                    )
                  )`;

export const userOwnedTransactionSql = (userId: bigint) => Prisma.sql`(
              EXISTS (
                SELECT 1
                FROM accounts scoped_account_from
                WHERE scoped_account_from.account_id = transactions.accounts_account_from_id
                  AND scoped_account_from.users_user_id = ${userId}
              )
              OR EXISTS (
                SELECT 1
                FROM accounts scoped_account_to
                WHERE scoped_account_to.account_id = transactions.accounts_account_to_id
                  AND scoped_account_to.users_user_id = ${userId}
              )
            )`;

export const investmentDebitSql = () => Prisma.sql`transactions.type = ${MYFIN.TRX_TYPES.EXPENSE}
                  OR transactions.type = ${MYFIN.TRX_TYPES.TRANSFER}`;

export const investmentAccountJoinSql = (userId: bigint) => Prisma.sql`INNER JOIN accounts
            ON accounts.account_id = transactions.accounts_account_from_id
            OR accounts.account_id = transactions.accounts_account_to_id
          WHERE accounts.users_user_id = ${userId}
            AND accounts.type = ${MYFIN.ACCOUNT_TYPES.INVESTING}
            AND transactions.type != ${MYFIN.TRX_TYPES.TRANSFER}`;
