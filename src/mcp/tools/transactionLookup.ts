import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import TransactionService from '../../services/transactionService.js';
import { centsToAmount, isoDate, named, trxTypeLabel } from './format.js';

/**
 * There is no REST route that returns a single transaction, so the write tools read the one they
 * are about to change or delete here. Ownership is checked with the same rule the controllers use:
 * a transaction belongs to the user when either of its accounts does.
 */

export type StoredTransaction = {
  transactionId: bigint;
  type: string;
  /** Unix seconds. */
  dateTimestamp: number;
  /** Decimal amount. */
  amount: number;
  description: string;
  accountFromId: bigint | null;
  accountToId: bigint | null;
  categoryId: bigint | null;
  entityId: bigint | null;
  isEssential: boolean;
  tagNames: string[];
  /** The transaction as tool results show it. */
  view: Record<string, unknown>;
};

export const findOwnedTransaction = async (
  userId: bigint,
  transactionId: number | bigint,
  dbClient: Prisma.TransactionClient = prisma
): Promise<StoredTransaction | null> => {
  const id = BigInt(transactionId);
  if (!(await TransactionService.doesTransactionBelongToUser(userId, id, dbClient as never))) {
    return null;
  }
  const trx = await dbClient.transactions.findUnique({
    where: { transaction_id: id },
    include: {
      categories: { select: { name: true } },
      entities: { select: { name: true } },
      accounts_transactions_accounts_account_from_idToaccounts: { select: { name: true } },
      accounts_transactions_accounts_account_to_idToaccounts: { select: { name: true } },
      transaction_has_tags: { include: { tags: { select: { tag_id: true, name: true } } } },
    },
  });
  if (!trx) return null;
  const tags = trx.transaction_has_tags.map((link) => link.tags);
  const amount = centsToAmount(trx.amount);
  return {
    transactionId: trx.transaction_id,
    type: trx.type,
    dateTimestamp: Number(trx.date_timestamp),
    amount,
    description: trx.description ?? '',
    accountFromId: trx.accounts_account_from_id,
    accountToId: trx.accounts_account_to_id,
    categoryId: trx.categories_category_id,
    entityId: trx.entities_entity_id,
    isEssential: trx.is_essential,
    tagNames: tags.map((tag) => tag.name),
    view: {
      transaction_id: Number(trx.transaction_id),
      date: isoDate(trx.date_timestamp),
      type: trxTypeLabel(trx.type),
      amount,
      description: trx.description ?? '',
      category: named(trx.categories_category_id, trx.categories?.name),
      entity: named(trx.entities_entity_id, trx.entities?.name),
      account_from: named(
        trx.accounts_account_from_id,
        trx.accounts_transactions_accounts_account_from_idToaccounts?.name
      ),
      account_to: named(
        trx.accounts_account_to_id,
        trx.accounts_transactions_accounts_account_to_idToaccounts?.name
      ),
      tags: tags.map((tag) => ({ id: Number(tag.tag_id), name: tag.name })),
      is_essential: trx.is_essential,
    },
  };
};
