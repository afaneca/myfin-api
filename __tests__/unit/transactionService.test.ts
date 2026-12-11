import { describe, expect, test } from 'vitest';
import APIError from '../../src/errorHandling/apiError.js';
import TagService from '../../src/services/tagService.js';
import TransactionService, { accountProblem } from '../../src/services/transactionService.js';
import { mockedPrisma } from './prisma.mock.js';

const USER_ID = 1n;
const TRX_ID = 100n;

describe('transactionService.doesTransactionBelongToUser', () => {
  test('only matches accounts that belong to the user', async () => {
    mockedPrisma.transactions.findFirst.mockResolvedValue({
      transaction_id: TRX_ID,
      accounts_account_from_id: 5n,
      accounts_account_to_id: null,
    } as never);
    mockedPrisma.accounts.findFirst.mockResolvedValue({ account_id: 5n } as never);

    await expect(
      TransactionService.doesTransactionBelongToUser(USER_ID, TRX_ID, mockedPrisma)
    ).resolves.toBe(true);
    expect(mockedPrisma.accounts.findFirst).toHaveBeenCalledWith({
      where: { account_id: { in: [5n] }, users_user_id: USER_ID },
      select: { account_id: true },
    });
  });

  test('returns false when none of the accounts belong to the user', async () => {
    mockedPrisma.transactions.findFirst.mockResolvedValue({
      transaction_id: TRX_ID,
      accounts_account_from_id: 5n,
      accounts_account_to_id: 6n,
    } as never);
    mockedPrisma.accounts.findFirst.mockResolvedValue(null);

    await expect(
      TransactionService.doesTransactionBelongToUser(USER_ID, TRX_ID, mockedPrisma)
    ).resolves.toBe(false);
    expect(mockedPrisma.accounts.findFirst).toHaveBeenCalledWith({
      where: { account_id: { in: [5n, 6n] }, users_user_id: USER_ID },
      select: { account_id: true },
    });
  });

  test('returns false for missing transactions or transactions without accounts', async () => {
    mockedPrisma.transactions.findFirst.mockResolvedValueOnce(null);
    await expect(
      TransactionService.doesTransactionBelongToUser(USER_ID, TRX_ID, mockedPrisma)
    ).resolves.toBe(false);

    mockedPrisma.transactions.findFirst.mockResolvedValueOnce({
      transaction_id: TRX_ID,
      accounts_account_from_id: null,
      accounts_account_to_id: null,
    } as never);
    await expect(
      TransactionService.doesTransactionBelongToUser(USER_ID, TRX_ID, mockedPrisma)
    ).resolves.toBe(false);
    expect(mockedPrisma.accounts.findFirst).not.toHaveBeenCalled();
  });
});

describe('tagService.addTagToTransaction', () => {
  test('rejects transactions that do not belong to the user', async () => {
    mockedPrisma.transactions.findFirst.mockResolvedValue({
      transaction_id: TRX_ID,
      accounts_account_from_id: 5n,
      accounts_account_to_id: null,
    } as never);
    mockedPrisma.accounts.findFirst.mockResolvedValue(null);
    mockedPrisma.tags.findFirst.mockResolvedValue({ tag_id: 7n } as never);

    await expect(
      TagService.addTagToTransaction(USER_ID, TRX_ID, 7n, mockedPrisma)
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.transaction_has_tags.create).not.toHaveBeenCalled();
  });

  test('rejects tags that do not belong to the user', async () => {
    mockedPrisma.transactions.findFirst.mockResolvedValue({
      transaction_id: TRX_ID,
      accounts_account_from_id: 5n,
      accounts_account_to_id: null,
    } as never);
    mockedPrisma.accounts.findFirst.mockResolvedValue({ account_id: 5n } as never);
    mockedPrisma.tags.findFirst.mockResolvedValue(null);

    await expect(
      TagService.addTagToTransaction(USER_ID, TRX_ID, 7n, mockedPrisma)
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.tags.findFirst).toHaveBeenCalledWith({
      where: { tag_id: 7n, users_user_id: USER_ID },
      select: { tag_id: true },
    });
    expect(mockedPrisma.transaction_has_tags.create).not.toHaveBeenCalled();
  });

  test('links the tag when both the transaction and the tag belong to the user', async () => {
    mockedPrisma.transactions.findFirst.mockResolvedValue({
      transaction_id: TRX_ID,
      accounts_account_from_id: 5n,
      accounts_account_to_id: null,
    } as never);
    mockedPrisma.accounts.findFirst.mockResolvedValue({ account_id: 5n } as never);
    mockedPrisma.tags.findFirst.mockResolvedValue({ tag_id: 7n } as never);

    await TagService.addTagToTransaction(USER_ID, TRX_ID, 7n, mockedPrisma);
    expect(mockedPrisma.transaction_has_tags.create).toHaveBeenCalledWith({
      data: { transactions_transaction_id: TRX_ID, tags_tag_id: 7n },
    });
  });
});

describe('transactionService account ownership', () => {
  const baseTrx = {
    amount: 10,
    category_id: null,
    date_timestamp: 1_750_000_000,
    description: 'test',
    entity_id: null,
    is_essential: false,
    tags: [],
  };

  test('createTransaction rejects accounts that do not belong to the user', async () => {
    mockedPrisma.accounts.findUnique.mockResolvedValue(null);

    await expect(
      TransactionService.createTransaction(
        USER_ID,
        { ...baseTrx, type: 'E', account_from_id: 5n, account_to_id: null },
        mockedPrisma
      )
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.accounts.findUnique).toHaveBeenCalledWith({
      where: { users_user_id: USER_ID, account_id: 5n },
    });
    expect(mockedPrisma.transactions.create).not.toHaveBeenCalled();
  });

  test('createTransaction checks both accounts of a transfer', async () => {
    mockedPrisma.accounts.findUnique.mockImplementation((async (args) =>
      args.where.account_id === 5n ? { account_id: 5n } : null) as never);

    await expect(
      TransactionService.createTransaction(
        USER_ID,
        { ...baseTrx, type: 'T', account_from_id: 5n, account_to_id: 6n },
        mockedPrisma
      )
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.accounts.findUnique).toHaveBeenCalledTimes(2);
    expect(mockedPrisma.transactions.create).not.toHaveBeenCalled();
  });

  test('updateTransaction rejects new accounts that do not belong to the user', async () => {
    mockedPrisma.transactions.findUniqueOrThrow.mockResolvedValue({
      transaction_id: TRX_ID,
      type: 'E',
      date_timestamp: 1_750_000_000n,
      accounts_account_from_id: 5n,
      accounts_account_to_id: null,
    } as never);
    mockedPrisma.transactions.findFirst.mockResolvedValue({
      transaction_id: TRX_ID,
      accounts_account_from_id: 5n,
      accounts_account_to_id: null,
    } as never);
    mockedPrisma.accounts.findFirst.mockResolvedValue({ account_id: 5n } as never);
    mockedPrisma.accounts.findUnique.mockResolvedValue(null);

    await expect(
      TransactionService.updateTransaction(
        USER_ID,
        {
          new_amount: 10,
          new_type: 'E',
          new_description: '',
          new_entity_id: null,
          new_account_from_id: 9n,
          new_account_to_id: null,
          new_category_id: null,
          new_date_timestamp: 1_750_000_000,
          new_is_essential: false,
          transaction_id: TRX_ID,
          tags: [],
          is_split: false,
          split_tags: [],
        } as never,
        mockedPrisma
      )
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.transactions.update).not.toHaveBeenCalled();
  });
});

describe('transactionService category and entity ownership', () => {
  const ownedAccount = () =>
    mockedPrisma.accounts.findUnique.mockResolvedValue({ account_id: 5n } as never);
  const newExpense = (fields: Record<string, unknown>) => ({
    amount: 10,
    category_id: null,
    date_timestamp: 1_750_000_000,
    description: 'test',
    entity_id: null,
    is_essential: false,
    tags: [],
    type: 'E',
    account_from_id: 5n,
    account_to_id: null,
    ...fields,
  });

  test('createTransaction rejects a category that does not belong to the user', async () => {
    ownedAccount();
    mockedPrisma.categories.findFirst.mockResolvedValue(null);

    await expect(
      TransactionService.createTransaction(
        USER_ID,
        newExpense({ category_id: 3n }) as never,
        mockedPrisma
      )
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.categories.findFirst).toHaveBeenCalledWith({
      where: { category_id: 3n, users_user_id: USER_ID },
      select: { category_id: true },
    });
    expect(mockedPrisma.transactions.create).not.toHaveBeenCalled();
  });

  test('createTransaction rejects an entity that does not belong to the user', async () => {
    ownedAccount();
    mockedPrisma.entities.findFirst.mockResolvedValue(null);

    await expect(
      TransactionService.createTransaction(
        USER_ID,
        newExpense({ entity_id: 4n }) as never,
        mockedPrisma
      )
    ).rejects.toMatchObject({ code: APIError.notAuthorized().code });
    expect(mockedPrisma.entities.findFirst).toHaveBeenCalledWith({
      where: { entity_id: 4n, users_user_id: USER_ID },
      select: { entity_id: true },
    });
    expect(mockedPrisma.transactions.create).not.toHaveBeenCalled();
  });

  test('createTransaction skips the checks when no category or entity is set', async () => {
    ownedAccount();
    mockedPrisma.transactions.create.mockRejectedValue(new Error('stop here'));

    await expect(
      TransactionService.createTransaction(USER_ID, newExpense({}) as never, mockedPrisma)
    ).rejects.toThrow('stop here');
    expect(mockedPrisma.categories.findFirst).not.toHaveBeenCalled();
    expect(mockedPrisma.entities.findFirst).not.toHaveBeenCalled();
  });
});

describe('transactionService.accountProblem', () => {
  test('accounts must match the transaction type', () => {
    expect(accountProblem('E', 1, undefined)).toBeNull();
    expect(accountProblem('E', undefined, 2)).toMatch(/account_from_id/);
    expect(accountProblem('I', undefined, 2)).toBeNull();
    expect(accountProblem('I', 1, null)).toMatch(/account_to_id/);
    expect(accountProblem('T', 1, 2)).toBeNull();
    expect(accountProblem('T', 1, null)).toMatch(/both/);
    expect(accountProblem('T', 1, 1)).toMatch(/different/);
  });
});
