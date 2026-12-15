import { describe, expect, test } from 'vitest';
import {
  calculatePeriodReturnMetrics,
  getPortfolioMonthKey,
} from '../../src/utils/ReturnMetricsCalculator.js';

const timestamp = (year: number, month: number, day: number) =>
  new Date(year, month - 1, day, 0, 0, 0).getTime() / 1000;

const periodEnd = (year: number, month: number, day: number) =>
  new Date(year, month - 1, day, 23, 59, 59).getTime() / 1000;

const transaction = (overrides: {
  date_timestamp: number;
  fees_taxes_amount?: bigint | number;
  fees_taxes_units?: bigint | number;
  total_price?: bigint | number;
  trx_type: string;
  units?: bigint | number;
}) => ({
  fees_taxes_amount: 0n,
  fees_taxes_units: 0,
  total_price: 0n,
  units: 0,
  ...overrides,
});

describe('ReturnMetricsCalculator', () => {
  test('returns insufficient data statuses with no value or cash flows', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 0,
      endingValue: 0,
      transactions: [],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 31),
      portfolioValueByMonth: new Map(),
    });

    expect(metrics.absolute_return_value).toBe(0);
    expect(metrics.simple_roi.status).toBe('insufficient_data');
    expect(metrics.portfolio_return.status).toBe('insufficient_data');
    expect(metrics.personal_return.status).toBe('insufficient_data');
  });

  test('keeps fees and costs in the absolute return', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 0,
      endingValue: 1000,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 1, 1),
          trx_type: 'B',
          total_price: 100000n,
          fees_taxes_amount: 1000n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 31),
      portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 1), 1000]]),
    });

    expect(metrics.absolute_return_value).toBe(-10);
    expect(metrics.cash_flows.contributions).toBe(1000);
    expect(metrics.cash_flows.fees_and_costs).toBe(10);
    expect(metrics.simple_roi.percentage).toBeCloseTo(-0.9901, 4);
  });

  test('counts external income as return', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 1000,
      endingValue: 1000,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 6, 1),
          trx_type: 'I',
          total_price: 10000n,
          fees_taxes_amount: 1500n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 12, 31),
      portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 12), 1000]]),
    });

    expect(metrics.absolute_return_value).toBe(85);
    expect(metrics.cash_flows.external_income).toBe(85);
    expect(metrics.cash_flows.fees_and_costs).toBe(15);
    expect(metrics.simple_roi.percentage).toBeCloseTo(8.5, 4);
  });

  test('chains monthly Modified Dietz returns', () => {
    const portfolioValueByMonth = new Map([
      [getPortfolioMonthKey(2025, 1), 1100],
      [getPortfolioMonthKey(2025, 2), 1210],
    ]);

    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 1000,
      endingValue: 1210,
      transactions: [],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 2, 28),
      portfolioValueByMonth,
    });

    expect(metrics.portfolio_return.status).toBe('ok');
    expect(metrics.portfolio_return.cumulative_percentage).toBeCloseTo(21, 4);
  });

  test('links the funded inception month with the following month', () => {
    const portfolioValueByMonth = new Map([
      [getPortfolioMonthKey(2025, 1), 1100],
      [getPortfolioMonthKey(2025, 2), 1210],
    ]);

    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 0,
      endingValue: 1210,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 1, 20),
          trx_type: 'B',
          total_price: 100000n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 2, 28),
      portfolioValueByMonth,
    });

    expect(metrics.absolute_return_value).toBe(210);
    expect(metrics.portfolio_return.status).toBe('ok');
    expect(metrics.portfolio_return.cumulative_percentage).toBeCloseTo(21, 4);
  });

  test('portfolio return is less distorted than simple ROI during same-month churn', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 1000,
      endingValue: 1100,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 1, 1),
          trx_type: 'B',
          total_price: 100000n,
        }),
        transaction({
          date_timestamp: timestamp(2025, 1, 20),
          trx_type: 'S',
          total_price: 100000n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 31),
      portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 1), 1100]]),
    });

    expect(metrics.absolute_return_value).toBe(100);
    expect(metrics.simple_roi.percentage).toBeCloseTo(5, 4);
    expect(metrics.portfolio_return.cumulative_percentage).toBeGreaterThan(
      metrics.simple_roi.percentage ?? 0
    );
  });

  test('keeps TWR and reports timing sensitivity for a near-total early withdrawal', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 6639.18,
      endingValue: 0,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 7, 1),
          trx_type: 'S',
          total_price: 660450n,
          fees_taxes_amount: 200n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 7, 1),
      periodEndTimestamp: periodEnd(2025, 7, 31),
      portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 7), 0]]),
    });

    expect(metrics.portfolio_return.status).toBe('ok');
    expect(metrics.portfolio_return.cumulative_percentage).not.toBeNull();
    expect(metrics.portfolio_return.data_issues).toContainEqual({
      code: 'cash_flow_timing_sensitivity',
      month: 7,
      year: 2025,
    });
  });

  test('does not report timing sensitivity for ordinary cash flows', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 1000,
      endingValue: 1120,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 1, 15),
          trx_type: 'B',
          total_price: 10000n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 31),
      portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 1), 1120]]),
    });

    expect(metrics.portfolio_return.status).toBe('ok');
    expect(metrics.portfolio_return.data_issues).toEqual([]);
  });

  test('calculates XIRR for irregular dated personal return', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 0,
      endingValue: 0,
      transactions: [
        transaction({
          date_timestamp: timestamp(2024, 1, 1),
          trx_type: 'B',
          total_price: 100000n,
        }),
        transaction({
          date_timestamp: timestamp(2025, 1, 1),
          trx_type: 'S',
          total_price: 110000n,
        }),
      ],
      periodStartTimestamp: timestamp(2024, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 1),
      portfolioValueByMonth: new Map(),
    });

    expect(metrics.personal_return.status).toBe('ok');
    expect(metrics.personal_return.annualized_percentage).toBeCloseTo(10, 1);
  });

  test('returns no_solution when XIRR cash flows have no time span', () => {
    const metrics = calculatePeriodReturnMetrics({
      beginningValue: 0,
      endingValue: 0,
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 1, 1),
          trx_type: 'B',
          total_price: 100000n,
        }),
        transaction({
          date_timestamp: timestamp(2025, 1, 1),
          trx_type: 'S',
          total_price: 110000n,
        }),
      ],
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 1),
      portfolioValueByMonth: new Map(),
    });

    expect(metrics.personal_return.status).toBe('no_solution');
    expect(metrics.personal_return.annualized_percentage).toBeNull();
  });
});

test.each([1, 15, 30, 31])('weights first purchase on day %i from funding', (day) => {
  const result = calculatePeriodReturnMetrics({
    beginningValue: 0,
    endingValue: 1100,
    periodStartTimestamp: timestamp(2025, 1, 1),
    periodEndTimestamp: periodEnd(2025, 3, 31),
    transactions: [
      transaction({ date_timestamp: timestamp(2025, 3, day), trx_type: 'B', total_price: 100000 }),
    ],
    portfolioValueByMonth: new Map(),
  });
  expect(result.portfolio_return.cumulative_percentage).toBeCloseTo(10);
});
test('restarts after an empty month', () => {
  const result = calculatePeriodReturnMetrics({
    beginningValue: 1000,
    endingValue: 1100,
    periodStartTimestamp: timestamp(2025, 1, 1),
    periodEndTimestamp: periodEnd(2025, 3, 31),
    transactions: [
      transaction({ date_timestamp: timestamp(2025, 1, 20), trx_type: 'S', total_price: 100000 }),
      transaction({ date_timestamp: timestamp(2025, 3, 29), trx_type: 'B', total_price: 100000 }),
    ],
    portfolioValueByMonth: new Map([
      [getPortfolioMonthKey(2025, 1), 0],
      [getPortfolioMonthKey(2025, 2), 0],
    ]),
  });
  expect(result.portfolio_return.cumulative_percentage).toBeCloseTo(10);
});
test('legacy unit costs affect valuation only, including XIRR', () => {
  const run = (total_price: number) =>
    calculatePeriodReturnMetrics({
      beginningValue: 1000,
      endingValue: 950,
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 1, 31),
      transactions: [
        transaction({
          date_timestamp: timestamp(2025, 1, 15),
          trx_type: 'C',
          units: 0.5,
          total_price,
        }),
      ],
      portfolioValueByMonth: new Map(),
    });
  expect(run(5000)).toEqual(run(0));
  expect(run(5000).absolute_return_value).toBe(-50);
});

test.each([
  { source: 'B', paid: 0 },
  { source: 'B', paid: 1000 },
  { source: 'I', paid: 0 },
  { source: 'I', paid: 1000 },
])(
  'unfunded units ($source) use their first valuation as a baseline with $paid in other purchases',
  ({ source, paid }) => {
    const transactions = [
      transaction({ date_timestamp: timestamp(2025, 1, 7), trx_type: source, units: 1 }),
    ];
    if (paid)
      transactions.push(
        transaction({
          date_timestamp: timestamp(2025, 1, 15),
          trx_type: 'B',
          units: 10,
          total_price: paid * 100,
        })
      );
    const opening = paid + 100;
    const run = (month: number) =>
      calculatePeriodReturnMetrics({
        beginningValue: 0,
        endingValue: month === 1 ? opening : opening * 1.1,
        transactions,
        periodStartTimestamp: timestamp(2025, 1, 1),
        periodEndTimestamp: periodEnd(2025, month, 28),
        portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 1), opening]]),
      });
    expect(run(1).portfolio_return.cumulative_percentage).toBeNull();
    expect(run(2).portfolio_return.cumulative_percentage).toBeCloseTo(10);
    expect(run(2).absolute_return_value).toBeCloseTo(100 + opening * 0.1);
    if (!paid) expect(run(2).simple_roi.percentage).toBeNull();
  }
);

test('unit income after funding still contributes to first-month performance', () => {
  const result = calculatePeriodReturnMetrics({
    beginningValue: 0,
    endingValue: 1100,
    transactions: [
      transaction({
        date_timestamp: timestamp(2025, 1, 7),
        trx_type: 'B',
        units: 10,
        total_price: 100000,
      }),
      transaction({ date_timestamp: timestamp(2025, 1, 15), trx_type: 'I', units: 1 }),
    ],
    periodStartTimestamp: timestamp(2025, 1, 1),
    periodEndTimestamp: periodEnd(2025, 1, 31),
    portfolioValueByMonth: new Map(),
  });
  expect(result.portfolio_return.cumulative_percentage).toBeCloseTo(10);
});
