import { prisma } from '../../config/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import TransactionService, { TRANSACTION_WITH_NAMES } from '../../services/transactionService.js';
import { centsToAmount, isoDate, named, trxTypeLabel } from './format.js';

/**
 * There is no REST route that returns a single transaction, so the write tools read the one they
 * change or delete here, to show it. Ownership is checked with the same rule the controllers use:
 * a transaction belongs to the user when either of its accounts does.
 */

type TransactionWithNames = Prisma.transactionsGetPayload<{
  include: typeof TRANSACTION_WITH_NAMES;
}>;

/** The transaction as tool results show it. */
export const transactionView = (trx: TransactionWithNames) => {
  const tags = trx.transaction_has_tags.map((link) => link.tags);
  return {
    transaction_id: Number(trx.transaction_id),
    date: isoDate(trx.date_timestamp),
    type: trxTypeLabel(trx.type),
    amount: centsToAmount(trx.amount),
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
  };
};

/** The transaction as tool results show it, or null when it isn't the user's. */
export const findOwnedTransaction = async (userId: bigint, transactionId: number | bigint) => {
  const id = BigInt(transactionId);
  if (!(await TransactionService.doesTransactionBelongToUser(userId, id))) return null;
  const trx = await prisma.transactions.findUnique({
    where: { transaction_id: id },
    include: TRANSACTION_WITH_NAMES,
  });
  return trx && transactionView(trx);
};
