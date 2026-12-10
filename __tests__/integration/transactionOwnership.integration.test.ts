import { describe, expect, test } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { MYFIN } from '../../src/consts.js';
import CategoryService from '../../src/services/categoryService.js';
import TagService from '../../src/services/tagService.js';
import TransactionService from '../../src/services/transactionService.js';
import UserService from '../../src/services/userService.js';
import DateTimeUtils from '../../src/utils/DateTimeUtils.js';
import { assertCurrentAccountBalance, expectThrowErrorCode } from './utils/testUtils.js';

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

  test("another user cannot create or move transactions into the owner's accounts", async () => {
    const owner = await createUserWithAccount('acc-owner');
    const intruder = await createUserWithAccount('acc-intruder');
    const ownerSavings = await prisma.accounts.create({
      data: {
        name: 'Savings',
        type: MYFIN.ACCOUNT_TYPES.SAVINGS,
        description: '',
        exclude_from_budgets: false,
        status: MYFIN.ACCOUNT_STATUS.ACTIVE,
        users_user_id: owner.user.user_id,
        current_balance: 0n,
      },
    });
    const now = DateTimeUtils.getCurrentUnixTimestamp();
    const newTrx = (
      fields: Partial<Parameters<typeof TransactionService.createTransaction>[1]>
    ) => ({
      account_from_id: null,
      account_to_id: null,
      amount: 100,
      category_id: null,
      date_timestamp: now,
      description: 'test',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.INCOME,
      ...fields,
    });

    // The owner can still add income and transfer between their own accounts
    await TransactionService.createTransaction(
      owner.user.user_id,
      newTrx({ account_to_id: owner.account.account_id, amount: 500 })
    );
    await TransactionService.createTransaction(
      owner.user.user_id,
      newTrx({
        type: MYFIN.TRX_TYPES.TRANSFER,
        account_from_id: owner.account.account_id,
        account_to_id: ownerSavings.account_id,
        amount: 200,
      })
    );
    await assertCurrentAccountBalance(owner.account.account_id, 300);
    await assertCurrentAccountBalance(ownerSavings.account_id, 200);

    // The intruder cannot add income, expenses or transfers on the owner's accounts
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransaction(
          intruder.user.user_id,
          newTrx({ account_to_id: owner.account.account_id })
        ),
      401
    );
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransaction(
          intruder.user.user_id,
          newTrx({ type: MYFIN.TRX_TYPES.EXPENSE, account_from_id: owner.account.account_id })
        ),
      401
    );
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransaction(
          intruder.user.user_id,
          newTrx({
            type: MYFIN.TRX_TYPES.TRANSFER,
            account_from_id: intruder.account.account_id,
            account_to_id: owner.account.account_id,
          })
        ),
      401
    );

    // ...even on the side of the transaction that does not move money for its type,
    // which would otherwise show up in the owner's list and balance recalculations
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransaction(
          intruder.user.user_id,
          newTrx({
            account_to_id: intruder.account.account_id,
            account_from_id: owner.account.account_id,
          })
        ),
      401
    );

    // Nor repoint one of their own transactions to the owner's account
    const intruderTrx = await TransactionService.createTransaction(
      intruder.user.user_id,
      newTrx({ account_to_id: intruder.account.account_id, amount: 50 })
    );
    const updateIntruderTrx = (fields: Record<string, unknown>) =>
      TransactionService.updateTransaction(intruder.user.user_id, {
        new_amount: 50,
        new_account_from_id: null,
        new_account_to_id: intruder.account.account_id,
        new_entity_id: null,
        new_category_id: null,
        new_type: MYFIN.TRX_TYPES.INCOME,
        new_description: 'test',
        new_date_timestamp: now,
        new_is_essential: false,
        tags: [],
        is_split: false,
        split_tags: null,
        transaction_id: intruderTrx.transaction_id,
        ...fields,
      });
    await expectThrowErrorCode(
      () => updateIntruderTrx({ new_account_to_id: owner.account.account_id }),
      401
    );
    // ...or split it into the owner's account
    await expectThrowErrorCode(
      () =>
        updateIntruderTrx({
          new_amount: 25,
          is_split: true,
          split_amount: 25,
          split_type: MYFIN.TRX_TYPES.INCOME,
          split_account_to: owner.account.account_id,
          split_description: 'split',
          split_tags: [],
        }),
      401
    );

    // Bulk imports are checked the same way
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransactionsInBulk(intruder.user.user_id, [
          newTrx({ account_to_id: owner.account.account_id }),
        ]),
      401
    );
    // Missing and foreign transactions get the same answer
    await expectThrowErrorCode(() => updateIntruderTrx({ transaction_id: 999_999_999n }), 401);

    // Nothing changed for either user
    await assertCurrentAccountBalance(owner.account.account_id, 300);
    await assertCurrentAccountBalance(ownerSavings.account_id, 200);
    await assertCurrentAccountBalance(intruder.account.account_id, 50);
    expect(
      await prisma.transactions.count({
        where: {
          OR: [
            { accounts_account_from_id: owner.account.account_id },
            { accounts_account_to_id: owner.account.account_id },
          ],
        },
      })
    ).toBe(2);

    // The intruder can still edit their own transaction within their own accounts
    await updateIntruderTrx({ new_amount: 70 });
    await assertCurrentAccountBalance(intruder.account.account_id, 70);
  });

  test("another user cannot attach the owner's categories or entities to transactions", async () => {
    const owner = await createUserWithAccount('cat-owner');
    const intruder = await createUserWithAccount('cat-intruder');
    const createCategory = (userId: bigint, name: string) =>
      prisma.categories.create({
        data: {
          name,
          type: MYFIN.TRX_TYPES.EXPENSE,
          users_user_id: userId,
          status: MYFIN.CATEGORY_STATUS.ACTIVE,
          exclude_from_budgets: 0,
        },
      });
    const ownerCategory = await createCategory(owner.user.user_id, 'Groceries');
    const intruderCategory = await createCategory(intruder.user.user_id, 'Groceries');
    const ownerEntity = await prisma.entities.create({
      data: { name: 'Supermarket', users_user_id: owner.user.user_id },
    });
    const intruderEntity = await prisma.entities.create({
      data: { name: 'Supermarket', users_user_id: intruder.user.user_id },
    });

    const date = new Date(2025, 5, 15);
    const timestamp = date.getTime() / 1000;
    const expense = (account: bigint, fields: Record<string, unknown> = {}) => ({
      account_from_id: account,
      account_to_id: null,
      amount: 20,
      category_id: null,
      date_timestamp: timestamp,
      description: 'groceries',
      entity_id: null,
      is_essential: false,
      tags: [],
      type: MYFIN.TRX_TYPES.EXPENSE,
      ...fields,
    });

    // Owner flows: own category/entity and no category/entity both work
    await TransactionService.createTransaction(
      owner.user.user_id,
      expense(owner.account.account_id, {
        category_id: ownerCategory.category_id,
        entity_id: ownerEntity.entity_id,
      })
    );
    await TransactionService.createTransaction(
      owner.user.user_id,
      expense(owner.account.account_id)
    );

    // The intruder cannot create a transaction with the owner's category or entity
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransaction(
          intruder.user.user_id,
          expense(intruder.account.account_id, { category_id: ownerCategory.category_id })
        ),
      401
    );
    await expectThrowErrorCode(
      () =>
        TransactionService.createTransaction(
          intruder.user.user_id,
          expense(intruder.account.account_id, { entity_id: ownerEntity.entity_id })
        ),
      401
    );

    // ...nor move one of their own transactions (or a split of it) to them
    const intruderTrx = await TransactionService.createTransaction(
      intruder.user.user_id,
      expense(intruder.account.account_id, {
        category_id: intruderCategory.category_id,
        entity_id: intruderEntity.entity_id,
      })
    );
    const updateIntruderTrx = (fields: Record<string, unknown>) =>
      TransactionService.updateTransaction(intruder.user.user_id, {
        new_amount: 20,
        new_account_from_id: intruder.account.account_id,
        new_account_to_id: null,
        new_entity_id: intruderEntity.entity_id,
        new_category_id: intruderCategory.category_id,
        new_type: MYFIN.TRX_TYPES.EXPENSE,
        new_description: 'groceries',
        new_date_timestamp: timestamp,
        new_is_essential: false,
        tags: [],
        is_split: false,
        split_tags: null,
        transaction_id: intruderTrx.transaction_id,
        ...fields,
      });
    await expectThrowErrorCode(
      () => updateIntruderTrx({ new_category_id: ownerCategory.category_id }),
      401
    );
    await expectThrowErrorCode(
      () => updateIntruderTrx({ new_entity_id: ownerEntity.entity_id }),
      401
    );
    const split = {
      new_amount: 10,
      is_split: true,
      split_amount: 10,
      split_type: MYFIN.TRX_TYPES.EXPENSE,
      split_account_from: intruder.account.account_id,
      split_description: 'split',
      split_tags: [],
    };
    await expectThrowErrorCode(
      () => updateIntruderTrx({ ...split, split_category: ownerCategory.category_id }),
      401
    );
    await expectThrowErrorCode(
      () => updateIntruderTrx({ ...split, split_entity: ownerEntity.entity_id }),
      401
    );

    // The owner's budget totals only include the owner's transaction
    const ownerAmounts = await CategoryService.getAmountForCategoryInMonth(
      ownerCategory.category_id,
      6,
      2025
    );
    expect(Number(ownerAmounts.category_balance_debit)).toBe(20_00);
    expect(
      await prisma.transactions.count({
        where: {
          OR: [
            { categories_category_id: ownerCategory.category_id },
            { entities_entity_id: ownerEntity.entity_id },
          ],
        },
      })
    ).toBe(1);

    // The intruder can still edit their own transaction with their own category/entity
    await updateIntruderTrx({ new_amount: 30 });
    const updated = await prisma.transactions.findUniqueOrThrow({
      where: { transaction_id: intruderTrx.transaction_id },
    });
    expect(updated.amount).toBe(30_00n);
    expect(updated.categories_category_id).toBe(intruderCategory.category_id);
  });

  test("another user cannot delete the owner's tag or unlink it from transactions", async () => {
    const owner = await createUserWithAccount('tag-owner');
    const intruder = await createUserWithAccount('tag-intruder');
    const ownerTrx = await TransactionService.createTransaction(owner.user.user_id, {
      account_from_id: owner.account.account_id,
      account_to_id: null,
      amount: 15,
      category_id: null,
      date_timestamp: DateTimeUtils.getCurrentUnixTimestamp(),
      description: 'lunch',
      entity_id: null,
      is_essential: false,
      tags: ['Food'],
      type: MYFIN.TRX_TYPES.EXPENSE,
    });
    const ownerTag = await prisma.tags.findFirstOrThrow({
      where: { users_user_id: owner.user.user_id, name: 'Food' },
    });

    await expectThrowErrorCode(
      () => TagService.deleteTag(intruder.user.user_id, ownerTag.tag_id),
      401
    );
    expect(await getTagNames(ownerTrx.transaction_id)).toEqual(['Food']);

    await TagService.deleteTag(owner.user.user_id, ownerTag.tag_id);
    expect(await getTagNames(ownerTrx.transaction_id)).toEqual([]);
    expect(await prisma.tags.count({ where: { tag_id: ownerTag.tag_id } })).toBe(0);
  });
});
