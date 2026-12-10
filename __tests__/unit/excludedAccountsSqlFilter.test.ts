import { describe, expect, test } from 'vitest';
import { buildExcludedAccountsSqlFilter } from '../../src/utils/excludedAccountsSqlFilter.js';
import { mockedPrisma } from './prisma.mock.js';

describe('buildExcludedAccountsSqlFilter', () => {
  test('matches every account when none are excluded', async () => {
    mockedPrisma.accounts.findMany.mockResolvedValue([]);

    const filter = await buildExcludedAccountsSqlFilter(mockedPrisma);

    expect(filter.accountToIsNotExcluded.sql).toBe('1 = 1');
    expect(filter.accountFromIsNotExcluded.sql).toBe('1 = 1');
    expect(mockedPrisma.accounts.findMany).toHaveBeenCalledWith({
      where: { exclude_from_budgets: true },
      select: { account_id: true },
    });
  });

  test('builds parameterized NOT IN conditions scoped to the user', async () => {
    mockedPrisma.accounts.findMany.mockResolvedValue([
      { account_id: 3n },
      { account_id: 8n },
    ] as never);

    const filter = await buildExcludedAccountsSqlFilter(mockedPrisma, 1n);

    expect(mockedPrisma.accounts.findMany).toHaveBeenCalledWith({
      where: { exclude_from_budgets: true, users_user_id: 1n },
      select: { account_id: true },
    });
    expect(filter.accountToIsNotExcluded.sql).toBe('accounts_account_to_id NOT IN (?,?)');
    expect(filter.accountToIsNotExcluded.values).toEqual([3n, 8n]);
    expect(filter.accountFromIsNotExcluded.sql).toBe('accounts_account_from_id NOT IN (?,?)');
    expect(filter.accountFromIsNotExcluded.values).toEqual([3n, 8n]);
  });
});
