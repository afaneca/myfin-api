import { Prisma, type PrismaClient } from '../generated/prisma/client.js';

/**
 * Builds the SQL conditions that tell whether the destination and source accounts of a
 * transaction are not excluded from budgets. When userId is given, only that user's
 * excluded accounts are considered.
 */
export const buildExcludedAccountsSqlFilter = async (
  dbClient: Pick<PrismaClient, 'accounts'>,
  userId?: bigint
) => {
  const excludedAccounts = await dbClient.accounts.findMany({
    where: {
      exclude_from_budgets: true,
      ...(userId !== undefined ? { users_user_id: userId } : {}),
    },
    select: { account_id: true },
  });

  if (excludedAccounts.length === 0) {
    return {
      accountToIsNotExcluded: Prisma.sql`1 = 1`,
      accountFromIsNotExcluded: Prisma.sql`1 = 1`,
    };
  }

  const excludedAccountIds = Prisma.join(excludedAccounts.map((account) => account.account_id));
  return {
    accountToIsNotExcluded: Prisma.sql`accounts_account_to_id NOT IN (${excludedAccountIds})`,
    accountFromIsNotExcluded: Prisma.sql`accounts_account_from_id NOT IN (${excludedAccountIds})`,
  };
};
