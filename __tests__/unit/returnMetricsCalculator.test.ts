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

describe('full exit within a month', () => {
  const april = timestamp(2025, 4, 10);
  const buyTenUnits = transaction({
    date_timestamp: april,
    trx_type: 'B',
    units: 10,
    total_price: 100000,
  });
  const runMay = (
    beginningValue: number,
    endingValue: number,
    mayTransactions: ReturnType<typeof transaction>[],
    withHoldings = true
  ) =>
    calculatePeriodReturnMetrics({
      beginningValue,
      endingValue,
      transactions: mayTransactions,
      periodStartTimestamp: timestamp(2025, 5, 1),
      periodEndTimestamp: periodEnd(2025, 5, 31),
      portfolioValueByMonth: new Map(),
      holdingTransactions: withHoldings ? [buyTenUnits, ...mayTransactions] : undefined,
    }).portfolio_return;

  test('measures up to the sale when everything is sold early in the month', () => {
    const sellAll = [
      transaction({
        date_timestamp: timestamp(2025, 5, 2),
        trx_type: 'S',
        units: 10,
        total_price: 101000,
      }),
    ];

    const result = runMay(1000, 0, sellAll);
    expect(result.cumulative_percentage).toBeCloseTo(1, 6);
    expect(result.data_issues).toEqual([]);

    const wholeMonth = runMay(1000, 0, sellAll, false);
    expect(wholeMonth.cumulative_percentage).toBeGreaterThan(10);
    expect(wholeMonth.data_issues).toContainEqual({
      code: 'cash_flow_timing_sensitivity',
      month: 5,
      year: 2025,
    });
  });

  test('chains the sale and a later buy in the same month', () => {
    // +5% up to the sale on the 5th, then +10% from the buy on the 20th to month end.
    const result = runMay(1000, 550, [
      transaction({
        date_timestamp: timestamp(2025, 5, 5),
        trx_type: 'S',
        units: 10,
        total_price: 105000,
      }),
      transaction({
        date_timestamp: timestamp(2025, 5, 20),
        trx_type: 'B',
        units: 5,
        total_price: 50000,
      }),
    ]);
    expect(result.cumulative_percentage).toBeCloseTo((1.05 * 1.1 - 1) * 100, 6);
    expect(result.data_issues).toEqual([]);
  });

  test('reports a loss when everything is sold mid-month', () => {
    const result = runMay(2000, 0, [
      transaction({
        date_timestamp: timestamp(2025, 5, 15),
        trx_type: 'S',
        units: 10,
        total_price: 190000,
      }),
    ]);
    expect(result.cumulative_percentage).toBeCloseTo(-5, 6);
    expect(result.data_issues).toEqual([]);
  });

  test('leaves months with a partial sale unchanged', () => {
    const partialSale = [
      transaction({
        date_timestamp: timestamp(2025, 5, 10),
        trx_type: 'S',
        units: 5,
        total_price: 52000,
      }),
    ];
    expect(runMay(1000, 500, partialSale)).toEqual(runMay(1000, 500, partialSale, false));
  });

  test('selling out of one asset is not a full exit of a portfolio', () => {
    const otherAsset = transaction({
      date_timestamp: april,
      trx_type: 'B',
      units: 3,
      total_price: 30000,
    });
    const sellFirstAsset = [
      {
        ...transaction({
          date_timestamp: timestamp(2025, 5, 2),
          trx_type: 'S',
          units: 10,
          total_price: 101000,
        }),
        asset_id: 1,
      },
    ];
    const run = (holdingTransactions?: ReturnType<typeof transaction>[]) =>
      calculatePeriodReturnMetrics({
        beginningValue: 1300,
        endingValue: 310,
        transactions: sellFirstAsset,
        periodStartTimestamp: timestamp(2025, 5, 1),
        periodEndTimestamp: periodEnd(2025, 5, 31),
        portfolioValueByMonth: new Map(),
        holdingTransactions,
      }).portfolio_return;

    expect(
      run([{ ...buyTenUnits, asset_id: 1 }, { ...otherAsset, asset_id: 2 }, ...sellFirstAsset])
    ).toEqual(run());
  });
});

describe('income after a large withdrawal', () => {
  // Holds 5,000 at the start of October, then something happens in October and in November.
  const run = (
    october: ReturnType<typeof transaction>[],
    november: ReturnType<typeof transaction>[],
    values: { october: number; november: number }
  ) => {
    const holdings = [
      transaction({
        date_timestamp: timestamp(2025, 9, 1),
        trx_type: 'B',
        units: 5000,
        total_price: 500000,
      }),
      ...october,
      ...november,
    ];
    return calculatePeriodReturnMetrics({
      beginningValue: 5000,
      endingValue: values.november,
      transactions: [...october, ...november],
      periodStartTimestamp: timestamp(2025, 10, 1),
      periodEndTimestamp: periodEnd(2025, 11, 30),
      portfolioValueByMonth: new Map([[getPortfolioMonthKey(2025, 10), values.october]]),
      holdingTransactions: holdings,
    }).portfolio_return.data_issues;
  };
  const issue = { code: 'income_after_large_withdrawal', month: 11, year: 2025 };

  test('flags interest that lands on a small balance after most of the money left', () => {
    const issues = run(
      [
        transaction({
          date_timestamp: timestamp(2025, 10, 29),
          trx_type: 'S',
          units: 4950,
          total_price: 495000,
        }),
      ],
      [transaction({ date_timestamp: timestamp(2025, 11, 1), trx_type: 'I', units: 10 })],
      { october: 50, november: 60 }
    );
    expect(issues).toContainEqual(issue);
  });

  test('stays quiet for interest in an ordinary month', () => {
    const issues = run(
      [],
      [transaction({ date_timestamp: timestamp(2025, 11, 1), trx_type: 'I', units: 10 })],
      { october: 5000, november: 5010 }
    );
    expect(issues).toEqual([]);
  });

  test('stays quiet for a normal dividend after a partial sale', () => {
    const issues = run(
      [
        transaction({
          date_timestamp: timestamp(2025, 10, 10),
          trx_type: 'S',
          units: 1500,
          total_price: 150000,
        }),
      ],
      [transaction({ date_timestamp: timestamp(2025, 11, 15), trx_type: 'I', total_price: 2000 })],
      { october: 3500, november: 3500 }
    );
    expect(issues).toEqual([]);
  });
});

describe('months that start with nothing held', () => {
  const buyJanuary = transaction({
    date_timestamp: timestamp(2025, 1, 2),
    trx_type: 'B',
    units: 10,
    total_price: 100000,
  });
  const sellFebruary = transaction({
    date_timestamp: timestamp(2025, 2, 10),
    trx_type: 'S',
    units: 10,
    total_price: 101000,
  });
  const run = (
    later: ReturnType<typeof transaction>[],
    values: [number, number][],
    endMonth: number,
    endingValue: number
  ) => {
    const transactions = [buyJanuary, sellFebruary, ...later];
    return calculatePeriodReturnMetrics({
      beginningValue: 0,
      endingValue,
      transactions,
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, endMonth, 28),
      portfolioValueByMonth: new Map(
        values.map(([month, value]) => [getPortfolioMonthKey(2025, month), value])
      ),
      holdingTransactions: transactions,
    });
  };

  test('skips a month with only income and tax, and counts again from the next buy', () => {
    const metrics = run(
      [
        // €5 interest minus €1 tax paid after everything was sold.
        transaction({
          date_timestamp: timestamp(2025, 3, 1),
          trx_type: 'I',
          total_price: 500,
          fees_taxes_amount: 100,
        }),
        transaction({
          date_timestamp: timestamp(2025, 4, 1),
          trx_type: 'B',
          units: 10,
          total_price: 100000,
        }),
      ],
      [
        [1, 1005],
        [2, 0],
        [3, 0],
      ],
      4,
      1020
    );

    // January +0.5%, February up to the sale +0.5%, March skipped, April +2%.
    expect(metrics.portfolio_return.cumulative_percentage).toBeCloseTo((1.01 * 1.02 - 1) * 100, 6);
    expect(metrics.absolute_return_value).toBeCloseTo(10 + 4 + 20, 6);
  });

  test('skips a month that only carries a stale value', () => {
    const metrics = run(
      [],
      [
        [1, 1005],
        [2, 50],
      ],
      3,
      40
    );

    expect(metrics.portfolio_return.cumulative_percentage).toBeCloseTo(1, 6);
  });

  test('leaves months that hold units unchanged', () => {
    const transactions = [
      buyJanuary,
      transaction({
        date_timestamp: timestamp(2025, 2, 10),
        trx_type: 'S',
        units: 4,
        total_price: 40000,
      }),
    ];
    const input = {
      beginningValue: 0,
      endingValue: 620,
      transactions,
      periodStartTimestamp: timestamp(2025, 1, 1),
      periodEndTimestamp: periodEnd(2025, 3, 28),
      portfolioValueByMonth: new Map([
        [getPortfolioMonthKey(2025, 1), 1005],
        [getPortfolioMonthKey(2025, 2), 610],
      ]),
    };

    expect(calculatePeriodReturnMetrics({ ...input, holdingTransactions: transactions })).toEqual(
      calculatePeriodReturnMetrics(input)
    );
  });
});
