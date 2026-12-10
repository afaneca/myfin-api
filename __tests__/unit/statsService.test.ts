import { beforeEach, describe, expect, test, vi } from 'vitest';
import APIError from '../../src/errorHandling/apiError.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import BudgetService from '../../src/services/budgetService.js';
import CategoryService from '../../src/services/categoryService.js';
import EntityService from '../../src/services/entityService.js';
import StatsService from '../../src/services/statsService.js';
import TagService from '../../src/services/tagService.js';
import { mockedPrisma } from './prisma.mock.js';

const OWNER_ID = 1n;
const OTHER_USER_ID = 2n;
const CATEGORY_ID = 10n;
const ENTITY_ID = 20n;
const TAG_ID = 30n;

const evolutionCases = [
  {
    name: 'getCategoryExpensesEvolution',
    run: (userId: bigint) =>
      StatsService.getCategoryExpensesEvolution(userId, CATEGORY_ID, mockedPrisma),
    target: 'categories',
    where: { category_id: CATEGORY_ID },
    service: CategoryService,
    helper: 'getAmountForCategoryInMonth',
    targetId: CATEGORY_ID,
    amounts: { category_balance_credit: 50_00, category_balance_debit: 25_00 },
    expectedValue: 25,
  },
  {
    name: 'getCategoryIncomeEvolution',
    run: (userId: bigint) =>
      StatsService.getCategoryIncomeEvolution(userId, CATEGORY_ID, mockedPrisma),
    target: 'categories',
    where: { category_id: CATEGORY_ID },
    service: CategoryService,
    helper: 'getAmountForCategoryInMonth',
    targetId: CATEGORY_ID,
    amounts: { category_balance_credit: 50_00, category_balance_debit: 25_00 },
    expectedValue: 50,
  },
  {
    name: 'getEntityExpensesEvolution',
    run: (userId: bigint) =>
      StatsService.getEntityExpensesEvolution(userId, ENTITY_ID, mockedPrisma),
    target: 'entities',
    where: { entity_id: ENTITY_ID },
    service: EntityService,
    helper: 'getAmountForEntityInMonth',
    targetId: ENTITY_ID,
    amounts: { entity_balance_credit: 40_00, entity_balance_debit: 12_50 },
    expectedValue: 12.5,
  },
  {
    name: 'getEntityIncomeEvolution',
    run: (userId: bigint) => StatsService.getEntityIncomeEvolution(userId, ENTITY_ID, mockedPrisma),
    target: 'entities',
    where: { entity_id: ENTITY_ID },
    service: EntityService,
    helper: 'getAmountForEntityInMonth',
    targetId: ENTITY_ID,
    amounts: { entity_balance_credit: 40_00, entity_balance_debit: 12_50 },
    expectedValue: 40,
  },
  {
    name: 'getTagExpensesEvolution',
    run: (userId: bigint) => StatsService.getTagExpensesEvolution(userId, TAG_ID, mockedPrisma),
    target: 'tags',
    where: { tag_id: TAG_ID },
    service: TagService,
    helper: 'getAmountForTagInMonth',
    targetId: TAG_ID,
    amounts: { tag_balance_credit: 7_00, tag_balance_debit: 3_00 },
    expectedValue: 3,
  },
  {
    name: 'getTagIncomeEvolution',
    run: (userId: bigint) => StatsService.getTagIncomeEvolution(userId, TAG_ID, mockedPrisma),
    target: 'tags',
    where: { tag_id: TAG_ID },
    service: TagService,
    helper: 'getAmountForTagInMonth',
    targetId: TAG_ID,
    amounts: { tag_balance_credit: 7_00, tag_balance_debit: 3_00 },
    expectedValue: 7,
  },
] as const;

/** Collects every Prisma.Sql fragment interpolated into the mocked $queryRaw calls. */
const getRawQueryFragments = () =>
  mockedPrisma.$queryRaw.mock.calls.flatMap((call) =>
    call.slice(1).filter((value) => value instanceof Prisma.Sql)
  ) as Prisma.Sql[];

const containsOwnershipFilterFor = (userId: bigint) =>
  getRawQueryFragments().some(
    (fragment) =>
      fragment.sql.includes('owner_account.users_user_id') && fragment.values.includes(userId)
  );

describe('statsService evolution ownership checks', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(evolutionCases)('$name', (testCase) => {
    test('rejects ids that do not belong to the user', async () => {
      mockedPrisma[testCase.target].findFirst.mockResolvedValue(null);
      const budgetsSpy = vi.spyOn(BudgetService, 'getBudgetsUntilCertainMonth');
      const helperSpy = vi.spyOn(testCase.service, testCase.helper as never);

      await expect(testCase.run(OTHER_USER_ID)).rejects.toMatchObject({
        code: APIError.notAuthorized().code,
      });

      expect(mockedPrisma[testCase.target].findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...testCase.where, users_user_id: OTHER_USER_ID },
        })
      );
      expect(budgetsSpy).not.toHaveBeenCalled();
      expect(helperSpy).not.toHaveBeenCalled();
      expect(mockedPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    test('returns the monthly totals and forwards the user id for owned ids', async () => {
      mockedPrisma[testCase.target].findFirst.mockResolvedValue(testCase.where as never);
      vi.spyOn(BudgetService, 'getBudgetsUntilCertainMonth').mockResolvedValue([
        { month: 2, year: 2026 },
        { month: 1, year: 2026 },
      ] as never);
      const helperSpy = vi
        .spyOn(testCase.service, testCase.helper as never)
        .mockResolvedValue(testCase.amounts as never);

      await expect(testCase.run(OWNER_ID)).resolves.toEqual([
        { value: testCase.expectedValue, month: 2, year: 2026 },
        { value: testCase.expectedValue, month: 1, year: 2026 },
      ]);

      expect(helperSpy).toHaveBeenCalledTimes(2);
      expect(helperSpy).toHaveBeenCalledWith(
        testCase.targetId,
        2,
        2026,
        true,
        mockedPrisma,
        OWNER_ID
      );
      expect(helperSpy).toHaveBeenCalledWith(
        testCase.targetId,
        1,
        2026,
        true,
        mockedPrisma,
        OWNER_ID
      );
    });
  });
});

describe('monthly amount helpers forward the user id to the SQL query', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockedPrisma.accounts.findMany.mockResolvedValue([]);
    mockedPrisma.$queryRaw.mockResolvedValue([{}] as never);
  });

  test('getAmountForCategoryInMonth', async () => {
    await CategoryService.getAmountForCategoryInMonth(
      CATEGORY_ID,
      1,
      2026,
      true,
      mockedPrisma,
      OWNER_ID
    );
    expect(containsOwnershipFilterFor(OWNER_ID)).toBe(true);
  });

  test('getAmountForEntityInMonth', async () => {
    await EntityService.getAmountForEntityInMonth(ENTITY_ID, 1, 2026, true, mockedPrisma, OWNER_ID);
    expect(containsOwnershipFilterFor(OWNER_ID)).toBe(true);
  });

  test.each([true, false])(
    'getAmountForTagInMonth (includeTransfers=%s)',
    async (includeTransfers) => {
      await TagService.getAmountForTagInMonth(
        TAG_ID,
        1,
        2026,
        includeTransfers,
        mockedPrisma,
        OWNER_ID
      );
      expect(containsOwnershipFilterFor(OWNER_ID)).toBe(true);
    }
  );

  test('getAmountForTagInYear', async () => {
    await TagService.getAmountForTagInYear(TAG_ID, 2026, true, mockedPrisma, OWNER_ID);
    expect(containsOwnershipFilterFor(OWNER_ID)).toBe(true);
  });

  test('omitting the user id keeps the previous unfiltered query', async () => {
    await TagService.getAmountForTagInMonth(TAG_ID, 1, 2026, true, mockedPrisma);
    await EntityService.getAmountForEntityInMonth(ENTITY_ID, 1, 2026, true, mockedPrisma);
    await CategoryService.getAmountForCategoryInMonth(CATEGORY_ID, 1, 2026, true, mockedPrisma);
    expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(3);
    expect(getRawQueryFragments().some((fragment) => fragment.sql.includes('owner_account'))).toBe(
      false
    );
  });
});
