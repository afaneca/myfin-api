import { UNIT_EPSILON, compareTransactionsByTime, getUnitChange } from './investmentFifo.js';
import ROICalculator, { cashAmount, type TransactionFlowData } from './ROICalculator.js';

export type ReturnMetricStatus = 'ok' | 'insufficient_data' | 'no_solution' | 'invalid_data';

export type ReturnDataIssue = {
  asset_id?: number;
  asset_name?: string;
  code:
    | 'before_first_activity'
    | 'cash_flow_timing_sensitivity'
    | 'income_after_large_withdrawal'
    | 'missing_valuation'
    | 'possible_rollover_corruption'
    | 'missing_opening_valuation';
  month?: number;
  year: number;
};

export type PeriodReturnMetrics = {
  duration_days: number;
  absolute_return_value: number;
  cash_flows: {
    contributions: number;
    withdrawals: number;
    net: number;
    external_income: number;
    fees_and_costs: number;
  };
  simple_roi: {
    percentage: number | null;
    denominator: number | null;
    status: ReturnMetricStatus;
  };
  portfolio_return: {
    cumulative_percentage: number | null;
    annualized_percentage: number | null;
    method: 'linked_monthly_modified_dietz';
    status: ReturnMetricStatus;
    data_issues?: ReturnDataIssue[];
  };
  personal_return: {
    annualized_percentage: number | null;
    method: 'xirr';
    status: ReturnMetricStatus;
  };
};

export type ReturnMetricsTransaction = TransactionFlowData & {
  transaction_id?: bigint | number;
};

export type PortfolioMonthValue = {
  current_value: bigint | number;
  month: number;
  year: number;
};

const DAYS_PER_YEAR = 365.25;
const SECONDS_PER_DAY = 86400;
const EPSILON = 0.000001;

const toNumber = (value: bigint | number | string | null | undefined) => Number(value ?? 0);

const roundMoney = (value: number) => Number(value.toFixed(2));

const getTimestamp = (date: Date) => date.getTime() / 1000;

const getDateParts = (timestamp: number) => {
  const date = new Date(timestamp * 1000);
  return {
    month: date.getMonth() + 1,
    year: date.getFullYear(),
  };
};

const getMonthStartTimestamp = (year: number, month: number) =>
  getTimestamp(new Date(year, month - 1, 1, 0, 0, 0));

const getMonthEndTimestamp = (year: number, month: number) =>
  getTimestamp(new Date(year, month, 1, 0, 0, 0)) - 1;

const getPreviousMonth = (year: number, month: number) => {
  if (month > 1) return { month: month - 1, year };
  return { month: 12, year: year - 1 };
};

const incrementMonth = (year: number, month: number) => {
  if (month < 12) return { month: month + 1, year };
  return { month: 1, year: year + 1 };
};

export const getPortfolioMonthKey = (year: number, month: number) => `${year}-${month}`;

export const buildPortfolioValueByMonth = (snapshots: PortfolioMonthValue[]) => {
  const valuesByMonth = new Map<string, number>();

  for (const snapshot of snapshots) {
    const key = getPortfolioMonthKey(snapshot.year, snapshot.month);
    const currentValue = toNumber(snapshot.current_value);
    valuesByMonth.set(key, (valuesByMonth.get(key) ?? 0) + currentValue);
  }

  return valuesByMonth;
};

export const createEmptyReturnMetrics = (): PeriodReturnMetrics => ({
  duration_days: 0,
  absolute_return_value: 0,
  cash_flows: {
    contributions: 0,
    withdrawals: 0,
    net: 0,
    external_income: 0,
    fees_and_costs: 0,
  },
  simple_roi: {
    percentage: null,
    denominator: null,
    status: 'insufficient_data',
  },
  portfolio_return: {
    cumulative_percentage: null,
    annualized_percentage: null,
    method: 'linked_monthly_modified_dietz',
    status: 'insufficient_data',
    data_issues: [],
  },
  personal_return: {
    annualized_percentage: null,
    method: 'xirr',
    status: 'insufficient_data',
  },
});

const getExternalFees = (transaction: ReturnMetricsTransaction) => {
  const feesAmount = toNumber(transaction.fees_taxes_amount) / 100;
  const feesUnits = toNumber(transaction.fees_taxes_units);
  return feesUnits > 0 ? 0 : feesAmount;
};

const getTransactionCashFlowBreakdown = (transaction: ReturnMetricsTransaction) => {
  const totalPrice = cashAmount(transaction) / 100;
  const units = toNumber(transaction.units);
  const externalFees = getExternalFees(transaction);

  let contributions = 0;
  let withdrawals = 0;
  let externalIncome = 0;
  let feesAndCosts = 0;

  switch (transaction.trx_type) {
    case 'B':
      if (!(totalPrice === 0 && units > 0)) {
        contributions = totalPrice;
      }
      feesAndCosts = externalFees;
      break;
    case 'S':
      withdrawals = totalPrice;
      feesAndCosts = externalFees;
      break;
    case 'I':
      if (units > 0) {
        feesAndCosts = externalFees;
      } else if (totalPrice > 0) {
        externalIncome = totalPrice - externalFees;
        feesAndCosts = externalFees;
      }
      break;
    case 'C':
      feesAndCosts = totalPrice + externalFees;
      break;
  }

  return {
    contributions,
    withdrawals,
    externalIncome,
    feesAndCosts,
  };
};

const getTransactionXirrCashFlows = (transaction: ReturnMetricsTransaction) => {
  const { totalNetFlows, totalIncome } = ROICalculator.calculateROI(0, [transaction]);
  const amount = totalIncome - totalNetFlows;
  return Math.abs(amount) > EPSILON
    ? [{ amount, date_timestamp: Number(transaction.date_timestamp) }]
    : [];
};

const getCashFlows = (transactions: ReturnMetricsTransaction[]) => {
  const roiTotals = ROICalculator.calculateROI(0, transactions);
  let contributions = 0;
  let withdrawals = 0;
  let externalIncome = 0;
  let feesAndCosts = 0;

  for (const transaction of transactions) {
    const breakdown = getTransactionCashFlowBreakdown(transaction);
    contributions += breakdown.contributions;
    withdrawals += breakdown.withdrawals;
    externalIncome += breakdown.externalIncome;
    feesAndCosts += breakdown.feesAndCosts;
  }

  return {
    contributions: roundMoney(contributions),
    withdrawals: roundMoney(withdrawals),
    net: roundMoney(roiTotals.totalNetFlows),
    external_income: roundMoney(roiTotals.totalIncome || externalIncome),
    fees_and_costs: roundMoney(feesAndCosts),
  };
};

const calculateModifiedDietzReturn = (
  beginningValue: number,
  endingValue: number,
  transactions: ReturnMetricsTransaction[],
  periodStartTimestamp: number,
  periodEndTimestamp: number
) => {
  const duration = Math.max(periodEndTimestamp - periodStartTimestamp, 1);
  let weightedNetFlows = 0;
  let totalNetFlows = 0;
  let totalIncome = 0;

  for (const transaction of transactions) {
    const transactionTimestamp = toNumber(transaction.date_timestamp);
    const transactionRoi = ROICalculator.calculateROI(0, [transaction]);
    // A period that starts and ends at the same moment (bought and sold out together) counts the
    // money that came in, not the money that left.
    const weight =
      periodEndTimestamp > periodStartTimestamp
        ? Math.max(0, Math.min(1, (periodEndTimestamp - transactionTimestamp) / duration))
        : transactionRoi.totalNetFlows > 0
          ? 1
          : 0;

    weightedNetFlows += transactionRoi.totalNetFlows * weight;
    totalNetFlows += transactionRoi.totalNetFlows;
    totalIncome += transactionRoi.totalIncome;
  }

  const numerator = endingValue + totalIncome - beginningValue - totalNetFlows;
  const denominator = beginningValue + weightedNetFlows;

  if (Math.abs(denominator) <= EPSILON) {
    return {
      percentage: null,
      status: Math.abs(numerator) <= EPSILON ? 'insufficient_data' : 'no_solution',
    } as const;
  }

  return {
    percentage: numerator / denominator,
    status: 'ok',
    isTimingSensitive:
      Math.abs(totalNetFlows) > EPSILON &&
      Math.abs(denominator) <
        Math.max(Math.abs(beginningValue), Math.abs(endingValue), Math.abs(totalNetFlows)) * 0.1,
  } as const;
};

/**
 * The moments when the measured holding starts (something is held again) or fully exits (the
 * units of every asset in the history reach zero), in time order. Selling out of one asset while
 * others are still held is not a full exit.
 */
const getHoldingChanges = (holdingTransactions: ReturnMetricsTransaction[]) => {
  const unitsByAsset = new Map<string, number>();
  const changes: Array<{ timestamp: number; held: boolean }> = [];
  let assetsHeld = 0;

  for (const transaction of [...holdingTransactions].sort(compareTransactionsByTime)) {
    const assetKey = String(transaction.asset_id ?? '');
    const unitsBefore = unitsByAsset.get(assetKey) ?? 0;
    const unitsAfter = unitsBefore + getUnitChange(transaction);
    unitsByAsset.set(assetKey, unitsAfter);

    const wasHeld = unitsBefore > UNIT_EPSILON;
    const isHeld = unitsAfter > UNIT_EPSILON;
    if (wasHeld && !isHeld) {
      assetsHeld--;
      if (assetsHeld === 0) {
        changes.push({ timestamp: toNumber(transaction.date_timestamp), held: false });
      }
    } else if (!wasHeld && isHeld) {
      assetsHeld++;
      if (assetsHeld === 1) {
        changes.push({ timestamp: toNumber(transaction.date_timestamp), held: true });
      }
    }
  }

  return changes;
};

/** Whether any units were held just before the given moment. */
const isHeldBefore = (
  holdingChanges: Array<{ timestamp: number; held: boolean }>,
  timestamp: number
) => holdingChanges.filter((change) => change.timestamp < timestamp).at(-1)?.held ?? false;

type MeasurementSegment = {
  beginningValue: number;
  endingValue: number;
  transactions: ReturnMetricsTransaction[];
  startTimestamp: number;
  endTimestamp: number;
  endsAtFullExit: boolean;
};

const isFundedBuy = (transaction: ReturnMetricsTransaction) =>
  transaction.trx_type === 'B' && Number(transaction.total_price) > 0;

/**
 * Splits a month at each full exit. Measuring the whole month after selling everything early
 * leaves a tiny denominator that blows small gains up, so the measurement stops at the exit,
 * where the value is zero, and starts again at the next funded buy in the same month.
 * Transactions between an exit and that buy stay with the exit's segment.
 */
const splitMonthAtFullExits = (
  month: Omit<MeasurementSegment, 'endsAtFullExit'>,
  fullExitTimestamps: number[]
): MeasurementSegment[] => {
  const segments: MeasurementSegment[] = [];
  let segmentStart = month.startTimestamp;
  let beginningValue = month.beginningValue;
  let remaining = month.transactions;

  for (const exitTimestamp of fullExitTimestamps) {
    if (exitTimestamp < segmentStart || exitTimestamp > month.endTimestamp) continue;

    const nextBuyTimestamp = remaining.reduce(
      (first, trx) =>
        isFundedBuy(trx) && toNumber(trx.date_timestamp) > exitTimestamp
          ? Math.min(first, toNumber(trx.date_timestamp))
          : first,
      Number.POSITIVE_INFINITY
    );
    segments.push({
      beginningValue,
      endingValue: 0,
      transactions: remaining.filter((trx) => toNumber(trx.date_timestamp) < nextBuyTimestamp),
      startTimestamp: segmentStart,
      endTimestamp: exitTimestamp,
      endsAtFullExit: true,
    });
    if (!Number.isFinite(nextBuyTimestamp)) return segments;

    remaining = remaining.filter((trx) => toNumber(trx.date_timestamp) >= nextBuyTimestamp);
    segmentStart = nextBuyTimestamp;
    beginningValue = 0;
  }

  segments.push({
    beginningValue,
    endingValue: month.endingValue,
    transactions: remaining,
    startTimestamp: segmentStart,
    endTimestamp: month.endTimestamp,
    endsAtFullExit: false,
  });
  return segments;
};

const measureSegment = (segment: MeasurementSegment) => {
  let measurementStart = segment.startTimestamp;
  if (segment.beginningValue <= EPSILON) {
    // Start (or restart) the clock when capital actually enters the portfolio.
    const firstBuy = segment.transactions.reduce(
      (first, trx) => (isFundedBuy(trx) ? Math.min(first, Number(trx.date_timestamp)) : first),
      Number.POSITIVE_INFINITY
    );
    // Gifts and income received before funding need a valuation before returns can be measured.
    if (
      segment.transactions.some(
        (trx) =>
          Number(trx.units) > 0 &&
          ((trx.trx_type === 'B' && Number(trx.total_price) === 0) ||
            (trx.trx_type === 'I' && Number(trx.date_timestamp) < firstBuy))
      )
    ) {
      return { type: 'skip' } as const;
    }
    // A segment that ends at a full exit may be bought and sold out at the same moment.
    const startsTooLate = segment.endsAtFullExit
      ? firstBuy > segment.endTimestamp
      : firstBuy >= segment.endTimestamp;
    if (
      !Number.isFinite(firstBuy) ||
      startsTooLate ||
      segment.transactions.some((trx) => Number(trx.date_timestamp) < firstBuy)
    ) {
      return { type: 'abort', status: 'insufficient_data' } as const;
    }
    measurementStart = firstBuy;
  }

  const segmentReturn = calculateModifiedDietzReturn(
    segment.beginningValue,
    segment.endingValue,
    segment.transactions,
    measurementStart,
    segment.endTimestamp
  );
  if (segmentReturn.status === 'no_solution') {
    return { type: 'abort', status: 'no_solution' } as const;
  }
  return { type: 'measured', measurementStart, segmentReturn } as const;
};

// A month whose return is at least this large (either way) is worth explaining.
const INCOME_AFTER_WITHDRAWAL_MIN_RETURN = 0.05;
// The month starts with less than this share of the money held the month before.
const INCOME_AFTER_WITHDRAWAL_MAX_REMAINING = 0.1;

const isIncomeOnly = (transaction: ReturnMetricsTransaction) =>
  transaction.trx_type === 'I' ||
  (transaction.trx_type === 'B' &&
    Number(transaction.total_price) === 0 &&
    Number(transaction.units) > 0);

/**
 * Interest is often paid after the month it was earned in. When most of the money was withdrawn
 * the month before, that income lands on a tiny balance and the month's return looks huge.
 * The data is fine, so nothing is corrected: the month is only flagged so it can be explained.
 */
const isIncomeAfterLargeWithdrawal = ({
  monthReturn,
  monthBeginningValue,
  monthTransactions,
  previousMonthBeginningValue,
  previousMonthTransactions,
}: {
  monthReturn: number;
  monthBeginningValue: number;
  monthTransactions: ReturnMetricsTransaction[];
  previousMonthBeginningValue: number;
  previousMonthTransactions: ReturnMetricsTransaction[];
}) => {
  if (Math.abs(monthReturn) < INCOME_AFTER_WITHDRAWAL_MIN_RETURN) return false;
  if (monthTransactions.length === 0 || !monthTransactions.every(isIncomeOnly)) return false;

  const previousFlows = ROICalculator.calculateROI(0, previousMonthTransactions);
  if (previousFlows.totalMoneyIn <= EPSILON) return false;

  const previousMonthCapital = previousMonthBeginningValue + previousFlows.totalMoneyOut;
  return monthBeginningValue < previousMonthCapital * INCOME_AFTER_WITHDRAWAL_MAX_REMAINING;
};

const calculateLinkedMonthlyModifiedDietz = (
  beginningValue: number,
  endingValue: number,
  transactions: ReturnMetricsTransaction[],
  periodStartTimestamp: number,
  periodEndTimestamp: number,
  portfolioValueByMonth: Map<string, number>,
  holdingTransactions?: ReturnMetricsTransaction[]
) => {
  const holdingChanges = holdingTransactions ? getHoldingChanges(holdingTransactions) : [];
  const fullExitTimestamps = holdingChanges
    .filter((change) => !change.held)
    .map((change) => change.timestamp);
  // Old data may lack units. Only rely on units when the history records them.
  const tracksUnits = (holdingTransactions ?? []).some((trx) => Number(trx.units) > 0);
  const allTransactions = holdingTransactions ?? transactions;
  const periodHasData =
    beginningValue > EPSILON ||
    endingValue > EPSILON ||
    transactions.length > 0 ||
    portfolioValueByMonth.size > 0;

  if (!periodHasData || periodEndTimestamp <= periodStartTimestamp) {
    return { percentage: null, status: 'insufficient_data' as ReturnMetricStatus };
  }

  const firstMonth = getDateParts(periodStartTimestamp);
  const lastMonth = getDateParts(periodEndTimestamp);
  let cursor = { ...firstMonth };
  let cumulativeFactor = 1;
  let firstMeasuredStart: number | undefined;
  let hasReturnPeriod = false;
  const dataIssues: ReturnDataIssue[] = [];

  while (
    cursor.year < lastMonth.year ||
    (cursor.year === lastMonth.year && cursor.month <= lastMonth.month)
  ) {
    const previousMonth = getPreviousMonth(cursor.year, cursor.month);
    const monthStartTimestamp = Math.max(
      getMonthStartTimestamp(cursor.year, cursor.month),
      periodStartTimestamp
    );
    const monthEndTimestamp = Math.min(
      getMonthEndTimestamp(cursor.year, cursor.month),
      periodEndTimestamp
    );
    const monthBeginningValue =
      cursor.year === firstMonth.year && cursor.month === firstMonth.month
        ? beginningValue
        : (portfolioValueByMonth.get(
            getPortfolioMonthKey(previousMonth.year, previousMonth.month)
          ) ?? 0);
    const monthEndingValue =
      cursor.year === lastMonth.year && cursor.month === lastMonth.month
        ? endingValue
        : (portfolioValueByMonth.get(getPortfolioMonthKey(cursor.year, cursor.month)) ?? 0);
    const monthTransactions = transactions.filter((transaction) => {
      const transactionTimestamp = toNumber(transaction.date_timestamp);
      return (
        transactionTimestamp >= monthStartTimestamp && transactionTimestamp <= monthEndTimestamp
      );
    });
    const monthHasData =
      monthBeginningValue > EPSILON || monthEndingValue > EPSILON || monthTransactions.length > 0;

    // A month that starts with nothing held and has no funded buy has no money to measure a
    // return against. Leftover income, tax or a stale value would only produce a fake percentage,
    // so the month is left out. It still counts in the absolute and personal returns.
    const startsEmptyWithoutFunding =
      tracksUnits &&
      !isHeldBefore(holdingChanges, monthStartTimestamp) &&
      !monthTransactions.some(isFundedBuy);

    if (monthHasData && !startsEmptyWithoutFunding) {
      const segments = splitMonthAtFullExits(
        {
          beginningValue: monthBeginningValue,
          endingValue: monthEndingValue,
          transactions: monthTransactions,
          startTimestamp: monthStartTimestamp,
          endTimestamp: monthEndTimestamp,
        },
        fullExitTimestamps
      );
      let isTimingSensitive = false;
      let monthFactor = 1;

      for (const segment of segments) {
        const measured = measureSegment(segment);
        if (measured.type === 'skip') continue;
        if (measured.type === 'abort') {
          return { percentage: null, status: measured.status as ReturnMetricStatus };
        }

        const { measurementStart, segmentReturn } = measured;
        if (segmentReturn.status === 'ok' && segmentReturn.percentage !== null) {
          firstMeasuredStart ??= measurementStart;
          cumulativeFactor *= 1 + segmentReturn.percentage;
          monthFactor *= 1 + segmentReturn.percentage;
          hasReturnPeriod = true;
          isTimingSensitive ||= segmentReturn.isTimingSensitive;
        }
      }

      if (isTimingSensitive) {
        dataIssues.push({
          code: 'cash_flow_timing_sensitivity',
          month: cursor.month,
          year: cursor.year,
        });
      }

      const monthBefore = getPreviousMonth(previousMonth.year, previousMonth.month);
      const previousMonthStart = getMonthStartTimestamp(previousMonth.year, previousMonth.month);
      if (
        isIncomeAfterLargeWithdrawal({
          monthReturn: monthFactor - 1,
          monthBeginningValue,
          monthTransactions,
          previousMonthBeginningValue:
            previousMonth.year === firstMonth.year && previousMonth.month === firstMonth.month
              ? beginningValue
              : (portfolioValueByMonth.get(
                  getPortfolioMonthKey(monthBefore.year, monthBefore.month)
                ) ?? 0),
          previousMonthTransactions: allTransactions.filter((transaction) => {
            const transactionTimestamp = toNumber(transaction.date_timestamp);
            return (
              transactionTimestamp >= previousMonthStart &&
              transactionTimestamp < getMonthStartTimestamp(cursor.year, cursor.month)
            );
          }),
        })
      ) {
        dataIssues.push({
          code: 'income_after_large_withdrawal',
          month: cursor.month,
          year: cursor.year,
        });
      }
    }

    cursor = incrementMonth(cursor.year, cursor.month);
  }

  if (!hasReturnPeriod) {
    return { percentage: null, status: 'insufficient_data' as ReturnMetricStatus };
  }

  return {
    firstMeasuredStart,
    percentage: (cumulativeFactor - 1) * 100,
    status: 'ok' as ReturnMetricStatus,
    dataIssues,
  };
};

const calculateAnnualizedPercentage = (
  cumulativePercentage: number | null,
  periodStartTimestamp: number,
  periodEndTimestamp: number
) => {
  if (cumulativePercentage === null) return null;

  const days = (periodEndTimestamp - periodStartTimestamp) / SECONDS_PER_DAY;
  if (days <= 0 || cumulativePercentage <= -100) return null;

  return ((1 + cumulativePercentage / 100) ** (DAYS_PER_YEAR / days) - 1) * 100;
};

const calculateXirr = (cashFlows: Array<{ amount: number; date_timestamp: number }>) => {
  const filteredFlows = cashFlows.filter((flow) => Math.abs(flow.amount) > EPSILON);
  const hasPositive = filteredFlows.some((flow) => flow.amount > 0);
  const hasNegative = filteredFlows.some((flow) => flow.amount < 0);

  if (!hasPositive || !hasNegative || filteredFlows.length < 2) {
    return { percentage: null, status: 'insufficient_data' as ReturnMetricStatus };
  }

  const firstTimestamp = Math.min(...filteredFlows.map((flow) => flow.date_timestamp));
  const hasTimeSpan = filteredFlows.some((flow) => flow.date_timestamp !== firstTimestamp);
  if (!hasTimeSpan) {
    return { percentage: null, status: 'no_solution' as ReturnMetricStatus };
  }

  const getNpv = (rate: number) =>
    filteredFlows.reduce((total, flow) => {
      const years = (flow.date_timestamp - firstTimestamp) / (SECONDS_PER_DAY * DAYS_PER_YEAR);
      return total + flow.amount / (1 + rate) ** years;
    }, 0);

  let low = -0.999999;
  let high = 1;
  let lowValue = getNpv(low);
  let highValue = getNpv(high);

  while (lowValue * highValue > 0 && high < 1000000) {
    high *= 2;
    highValue = getNpv(high);
  }

  if (!Number.isFinite(lowValue) || !Number.isFinite(highValue) || lowValue * highValue > 0) {
    return { percentage: null, status: 'no_solution' as ReturnMetricStatus };
  }

  for (let i = 0; i < 200; i++) {
    const mid = (low + high) / 2;
    const midValue = getNpv(mid);

    if (!Number.isFinite(midValue)) {
      return { percentage: null, status: 'no_solution' as ReturnMetricStatus };
    }

    if (Math.abs(midValue) <= EPSILON) {
      return { percentage: mid * 100, status: 'ok' as ReturnMetricStatus };
    }

    if (lowValue * midValue <= 0) {
      high = mid;
      highValue = midValue;
    } else {
      low = mid;
      lowValue = midValue;
    }
  }

  return { percentage: ((low + high) / 2) * 100, status: 'ok' as ReturnMetricStatus };
};

const calculatePersonalReturn = (
  beginningValue: number,
  endingValue: number,
  transactions: ReturnMetricsTransaction[],
  periodStartTimestamp: number,
  periodEndTimestamp: number
) => {
  const cashFlows: Array<{ amount: number; date_timestamp: number }> = [];

  if (beginningValue > EPSILON) {
    cashFlows.push({ amount: -beginningValue, date_timestamp: periodStartTimestamp });
  }

  for (const transaction of transactions) {
    cashFlows.push(...getTransactionXirrCashFlows(transaction));
  }

  if (endingValue > EPSILON) {
    cashFlows.push({ amount: endingValue, date_timestamp: periodEndTimestamp });
  }

  return calculateXirr(cashFlows);
};

export const calculatePeriodReturnMetrics = ({
  beginningValue,
  endingValue,
  transactions,
  periodStartTimestamp,
  periodEndTimestamp,
  portfolioValueByMonth,
  holdingTransactions,
}: {
  beginningValue: number;
  endingValue: number;
  transactions: ReturnMetricsTransaction[];
  periodStartTimestamp: number;
  periodEndTimestamp: number;
  portfolioValueByMonth: Map<string, number>;
  /**
   * Every transaction of what is being measured, from its first one. When given, a month in
   * which all units are sold is measured only up to the sale (see splitMonthAtFullExits).
   */
  holdingTransactions?: ReturnMetricsTransaction[];
}): PeriodReturnMetrics => {
  if (beginningValue <= EPSILON && transactions.length) {
    periodStartTimestamp = Math.max(
      periodStartTimestamp,
      transactions.reduce(
        (start, trx) => Math.min(start, Number(trx.date_timestamp)),
        periodEndTimestamp
      )
    );
  }
  const roiTotals = ROICalculator.calculateROI(0, transactions);
  const absoluteReturnValue =
    endingValue + roiTotals.totalIncome - beginningValue - roiTotals.totalNetFlows;
  const simpleDenominator = beginningValue + roiTotals.totalMoneyOut;
  const simplePercentage =
    simpleDenominator > EPSILON ? (absoluteReturnValue / simpleDenominator) * 100 : null;
  const portfolioReturn = calculateLinkedMonthlyModifiedDietz(
    beginningValue,
    endingValue,
    transactions,
    periodStartTimestamp,
    periodEndTimestamp,
    portfolioValueByMonth,
    holdingTransactions
  );
  const personalReturn = calculatePersonalReturn(
    beginningValue,
    endingValue,
    transactions,
    periodStartTimestamp,
    periodEndTimestamp
  );

  return {
    duration_days: Math.max(
      0,
      Math.floor((periodEndTimestamp - periodStartTimestamp + 1) / SECONDS_PER_DAY)
    ),
    absolute_return_value: roundMoney(absoluteReturnValue),
    cash_flows: getCashFlows(transactions),
    simple_roi: {
      percentage: simplePercentage,
      denominator: simpleDenominator > EPSILON ? roundMoney(simpleDenominator) : null,
      status: simpleDenominator > EPSILON ? 'ok' : 'insufficient_data',
    },
    portfolio_return: {
      cumulative_percentage: portfolioReturn.percentage,
      annualized_percentage: calculateAnnualizedPercentage(
        portfolioReturn.percentage,
        portfolioReturn.firstMeasuredStart ?? periodStartTimestamp,
        periodEndTimestamp
      ),
      method: 'linked_monthly_modified_dietz',
      status: portfolioReturn.status,
      data_issues: portfolioReturn.dataIssues ?? [],
    },
    personal_return: {
      annualized_percentage: personalReturn.percentage,
      method: 'xirr',
      status: personalReturn.status,
    },
  };
};
