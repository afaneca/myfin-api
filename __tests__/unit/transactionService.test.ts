import { describe, expect, test } from 'vitest';
import APIError from '../../src/errorHandling/apiError.js';
import TagService from '../../src/services/tagService.js';
import TransactionService from '../../src/services/transactionService.js';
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
