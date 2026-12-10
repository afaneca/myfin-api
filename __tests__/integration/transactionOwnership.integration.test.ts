import { describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import TagService from '../../src/services/tagService.js';
import TransactionService from '../../src/services/transactionService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';
import { expectThrowErrorCode } from './utils/testUtils.js';

const createUserWithAccount = async (username: string) => {
  const user = await UserService.createUser({
    username,
    password: '123',
    email: `${username}@myfinbudget.com`,
  });
  const account = await prisma.accounts.create({
    data: {
      name: 'Checking',
      type: MYFIN.ACCOUNT_TYPES.CHECKING,
      description: '',
      exclude_from_budgets: false,
      status: MYFIN.ACCOUNT_STATUS.ACTIVE,
      users_user_id: user.user_id,
      current_balance: 0n,
    },
  });
  return { user, account };
};

const getTagNames = async (transactionId: bigint) =>
  (
    await prisma.transaction_has_tags.findMany({
      where: { transactions_transaction_id: transactionId },
      select: { tags: { select: { name: true } } },
    })
  )
    .map((row) => row.tags.name)
    .sort();

describe('transaction ownership checks', () => {
  test("another user cannot change or retag the owner's transaction", async () => {
    const owner = await createUserWithAccount('trx-owner');
    const intruder = await createUserWithAccount('trx-intruder');

    const ownerTrx = await TransactionService.createTransaction(owner.user.user_id, {
      account_from_id: owner.account.account_id,
      account_to_id: null,
      amount: 42,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'groceries',
      entity_id: null,
      is_essential: false,
      tags: ['Food'],
      type: MYFIN.TRX_TYPES.EXPENSE,
    });
    const trxId = ownerTrx.transaction_id;
    const intruderTag = await prisma.tags.create({
      data: { name: 'Intruder tag', description: '', users_user_id: intruder.user.user_id },
    });

    // Ownership check itself
    expect(await TransactionService.doesTransactionBelongToUser(owner.user.user_id, trxId)).toBe(
      true
    );
    expect(await TransactionService.doesTransactionBelongToUser(intruder.user.user_id, trxId)).toBe(
      false
    );
    expect(
      await TransactionService.doesTransactionBelongToUser(owner.user.user_id, 999_999_999n)
    ).toBe(false);

    // Tags cannot be removed or added by another user
    await expectThrowErrorCode(
      () => TagService.deleteAllTagsFromTransaction(intruder.user.user_id, trxId),
      401
    );
    await expectThrowErrorCode(
      () => TagService.addTagToTransaction(intruder.user.user_id, trxId, intruderTag.tag_id),
      401
    );
    await expectThrowErrorCode(
      () => TagService.addTagToTransactionByName(intruder.user.user_id, trxId, 'Hijacked', true),
      401
    );
    // The owner cannot attach another user's tag either
    await expectThrowErrorCode(
      () => TagService.addTagToTransaction(owner.user.user_id, trxId, intruderTag.tag_id),
      401
    );
    expect(await getTagNames(trxId)).toEqual(['Food']);

    // The transaction cannot be moved to the intruder's account
    await expectThrowErrorCode(
      () =>
        TransactionService.updateTransaction(intruder.user.user_id, {
          new_amount: 1,
          new_account_from_id: intruder.account.account_id,
          new_account_to_id: null,
          new_entity_id: null,
          new_category_id: null,
          new_type: MYFIN.TRX_TYPES.EXPENSE,
          new_description: 'hijacked',
          new_date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
          new_is_essential: false,
          tags: ['Hijacked'],
          is_split: false,
          split_tags: null,
          transaction_id: trxId,
        }),
      401
    );
    const unchangedTrx = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: trxId },
    });
    expect(unchangedTrx.accounts_account_from_id).toBe(owner.account.account_id);
    expect(unchangedTrx.description).toBe('groceries');
    expect(unchangedTrx.amount).toBe(42_00n);
    expect(await getTagNames(trxId)).toEqual(['Food']);

    // The owner can still change their own transaction and tags
    await TransactionService.updateTransaction(owner.user.user_id, {
      new_amount: 50,
      new_account_from_id: owner.account.account_id,
      new_account_to_id: null,
      new_entity_id: null,
      new_category_id: null,
      new_type: MYFIN.TRX_TYPES.EXPENSE,
      new_description: 'groceries and snacks',
      new_date_timestamp: Number(unchangedTrx.date_timestamp),
      new_is_essential: false,
      tags: ['Food', 'Snacks'],
      is_split: false,
      split_tags: null,
      transaction_id: trxId,
    });
    expect(await getTagNames(trxId)).toEqual(['Food', 'Snacks']);
    await TagService.deleteAllTagsFromTransaction(owner.user.user_id, trxId);
    expect(await getTagNames(trxId)).toEqual([]);
  });
});
