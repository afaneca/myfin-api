import { Decimal } from '@prisma/client/runtime/client';
import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import type { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import Logger from '../utils/Logger.js';
import ROICalculator, { cashAmount, type TransactionFlowData } from '../utils/ROICalculator.js';
import {
  type PeriodReturnMetrics,
  type ReturnDataIssue,
  buildPortfolioValueByMonth,
  calculatePeriodReturnMetrics,
  createEmptyReturnMetrics,
} from '../utils/ReturnMetricsCalculator.js';
import {
  type AssetValuationMode,
  type CashValuationMonth,
  type ExistingValuation,
  type ValuationSource,
  calculateCashValuation,
  isComputedValuationMode,
} from '../utils/cashValuation.js';
import ConvertUtils from '../utils/convertUtils.js';
import { UNIT_EPSILON, calculateHoldings, getUnitChange } from '../utils/investmentFifo.js';
import InvestTransactionsService from './investTransactionsService.js';

interface CalculatedAssetAmounts {
  cost_basis?: number | null;
  avg_cost_per_unit?: number | null;
  realized_gain?: number | null;
  unrealized_gain?: number | null;
  net_cash_invested?: number;
  last_valuation_month?: string | null;
  valuation_warning?: 'sold_out_with_value' | 'units_changed_since_valuation' | null;
  mixed_transaction_count?: number;
  invested_value?: number;
  currently_invested_value?: number;
  withdrawn_amount?: number;
  current_value?: number;
  absolute_roi_value?: number;
  relative_roi_percentage?: number | string;
  price_per_unit?: number;
  fees_taxes?: number;
  income_amount?: number;
  cost_amount?: number;
}

export type InvestAssetWithCalculatedAmounts = CalculatedAssetAmounts & {
  asset_id?: bigint;
  name?: string;
  ticker?: string;
  type?: string;
  units?: number | Prisma.Decimal;
  broker?: string;
  valuation_mode?: AssetValuationMode;
  price_symbol?: string | null;
  price_currency?: string | null;
  price_status?: string | null;
  price_synced_at?: number | null;
  account_id?: bigint | null;
  return_metrics?: AssetReturnMetrics;
};

interface AssetReturnMetrics {
  by_year?: Record<number, YearlyAssetReturn>;
  current_year: PeriodReturnMetrics;
  global: PeriodReturnMetrics;
}

interface YearlyAssetReturn {
  beginning_value: number;
  ending_value: number;
  return_metrics: PeriodReturnMetrics;
}

interface AssetClassReturnStats {
  type: string;
  asset_count: number;
  cost_basis: number | null;
  invested_value: number;
  fees_taxes: number;
  current_value: number;
  allocation_percentage: number;
  return_metrics: Pick<AssetReturnMetrics, 'current_year' | 'global'>;
}

interface CalculatedAssetStats {
  // Global portfolio metrics
  global_roi_value: number;
  global_roi_percentage: number | string;
  total_current_value: number;
  total_currently_invested_value: number;

  // Current year metrics (using simple ROI)
  current_year_roi_value: number;
  current_year_roi_percentage: number;

  // Historical data
  net_investment_by_month: Record<string, number>;
  monthly_snapshots: Array<MonthlySnapshot>;
  current_value_distribution: Array<AssetTypeDistribution>;
  combined_roi_by_year: Record<number, YearlyROI>;
  return_metrics: {
    by_year: Record<number, PeriodReturnMetrics>;
    current_year: PeriodReturnMetrics;
    global: PeriodReturnMetrics;
  };
  returns_by_asset_class: Array<AssetClassReturnStats>;
  top_performing_assets: Array<InvestAssetWithCalculatedAmounts>;
}

interface MonthlySnapshot {
  observed_units?: number | null;
  /** The market close behind the month's value, for market-priced assets. */
  price_used?: number | null;
  month: number;
  year: number;
  units: number;
  invested_amount: number;
  current_value: number;
  withdrawn_amount: number;
  income_amount: number;
  cost_amount: number;
  fees_taxes: number;
  asset_id: bigint;
  asset_name: string;
  asset_ticker: string;
  asset_broker: string;
  valuation_source: ValuationSource;
  validation_status: SnapshotValidationStatus;
  validation_reasons: SnapshotValidationReason[];
}

type SnapshotValidationStatus = 'valid' | 'invalid' | 'needs_valuation' | 'suspicious';
type SnapshotValidationReason = Exclude<
  ReturnDataIssue['code'],
  'cash_flow_timing_sensitivity' | 'income_after_large_withdrawal' | 'missing_opening_valuation'
>;

type RawMonthlySnapshot = Omit<MonthlySnapshot, 'validation_status' | 'validation_reasons'> & {
  asset_created_at: bigint | number;
  first_transaction_timestamp: bigint | number | null;
};

interface AssetTypeDistribution {
  type: string;
  percentage: number | string;
  value: number;
}

interface YearlyROI {
  roi_percentage: number;
  roi_value: number;
  beginning_value: number;
  ending_value: number;
  total_net_flows: number;
  total_inflow: number;
  total_outflow: number;
  value_total_amount: number;
  contributions: number;
  withdrawals: number;
  return_metrics: PeriodReturnMetrics;
}

interface AssetValuationIssue {
  asset_id: bigint;
  asset_name: string;
  code: SnapshotValidationReason | 'sold_out_with_value' | 'units_changed_since_valuation';
  /** First and last month of the problem, when it is tied to monthly valuations. */
  month?: number;
  year?: number;
  to_month?: number;
  to_year?: number;
}

interface AssetRecalculationResult {
  assets_recalculated: number;
  snapshots_updated: number;
  issues: AssetValuationIssue[];
}

interface InvestAssetEvoSnapshot {
  month: number;
  year: number;
  units: Decimal;
  invested_amount: bigint | number;
  current_value: bigint | number;
  invest_assets_asset_id: bigint | number;
  created_at: bigint | number;
  updated_at: bigint | number;
  withdrawn_amount: bigint | number;
  income_amount: bigint | number;
  cost_amount: bigint | number;
  fees_taxes?: bigint | number;
  valuation_source?: ValuationSource;
}

interface Asset {
  assetId?: bigint;
  name: string;
  ticker?: string;
  units?: number;
  type: string;
  broker: string;
  valuation_mode?: AssetValuationMode;
  price_symbol?: string;
  price_currency?: string;
  price_status?: string;
  price_synced_at?: number;
  price_linked_at?: number | bigint;
}

/** A month to write: what the cash-like and market valuations have in common. */
export interface ComputedValuationMonth {
  month: number;
  year: number;
  current_value: number | null;
  current_source: ValuationSource | null;
  computed_value: number;
  result: 'add' | 'replace' | 'keep';
  price_used?: number | null;
}

interface CashValuationPreview {
  asset_id: bigint;
  first_month: number | null;
  first_year: number | null;
  months: CashValuationMonth[];
  add_count: number;
  replace_count: number;
  keep_count: number;
  /** Months the user typed, which replaceTyped would replace. */
  typed_count: number;
  current_value: number | null;
}

const getMonthIndex = (year: number, month: number) => year * 12 + month;

const getMonthIndexFromTimestamp = (timestamp: bigint | number) =>
  getMonthIndex(
    DateTimeUtils.getYearFromTimestamp(Number(timestamp)),
    DateTimeUtils.getMonthNumberFromTimestamp(Number(timestamp))
  );
class InvestAssetService {
  private static getSnapshotDataIssues(
    snapshots: MonthlySnapshot[],
    year?: number,
    transactions: TransactionFlowData[] = []
  ): ReturnDataIssue[] {
    const issues = new Map<string, ReturnDataIssue>();

    for (const snapshot of snapshots) {
      if (year !== undefined && snapshot.year !== year) continue;
      for (const code of snapshot.validation_reasons ?? []) {
        const issue: ReturnDataIssue = {
          asset_id: Number(snapshot.asset_id),
          asset_name: snapshot.asset_name,
          code,
          month: snapshot.month,
          year: snapshot.year,
        };
        issues.set(`${issue.asset_id}-${issue.year}-${issue.month}-${issue.code}`, issue);
      }
    }

    if (year !== undefined) {
      // A zero balance after a full exit is a valid opening. Check each holding separately.
      const december = new Map(
        snapshots
          .filter((s) => s.year === year - 1 && s.month === 12)
          .map((s) => [String(s.asset_id), s])
      );
      const balances = new Map<string, number>();
      const start = DateTimeUtils.getUnixTimestampFromDate(new Date(year, 0, 1));
      for (const trx of transactions) {
        if (Number(trx.date_timestamp) >= start || trx.asset_id == null) continue;
        if (!Number(trx.units) && !Number(trx.fees_taxes_units)) continue;
        const id = String(trx.asset_id);
        balances.set(id, (balances.get(id) ?? 0) + getUnitChange(trx));
      }
      for (const id of new Set([...balances.keys(), ...december.keys()])) {
        const snap = december.get(id);
        // A carried snapshot may still show units after a full sale.
        const held = (balances.get(id) ?? Number(snap?.units ?? 0)) > UNIT_EPSILON;
        if (
          held &&
          (!snap ||
            (Number(snap.current_value) === 0 &&
              snap.valuation_source !== 'observed' &&
              snap.valuation_source !== 'auto'))
        ) {
          issues.set(id, {
            code: 'missing_opening_valuation',
            year,
            asset_id: Number(id),
            asset_name:
              snap?.asset_name ??
              snapshots.find((item) => String(item.asset_id) === id)?.asset_name,
          });
        }
      }
    }
    return [...issues.values()];
  }

  private static withInvalidPortfolioReturn(
    metrics: PeriodReturnMetrics,
    issues: ReturnDataIssue[],
    status: 'invalid_data' | 'insufficient_data' = 'invalid_data'
  ): PeriodReturnMetrics {
    if (issues.length === 0) return metrics;
    if (issues.every((issue) => issue.code === 'missing_opening_valuation'))
      status = 'insufficient_data';
    const dataIssues = [...(metrics.portfolio_return.data_issues ?? []), ...issues].filter(
      (issue, index, allIssues) =>
        allIssues.findIndex(
          (candidate) =>
            candidate.asset_id === issue.asset_id &&
            candidate.code === issue.code &&
            candidate.month === issue.month &&
            candidate.year === issue.year
        ) === index
    );
    return {
      ...metrics,
      portfolio_return: {
        ...metrics.portfolio_return,
        cumulative_percentage: null,
        annualized_percentage: null,
        status,
        data_issues: dataIssues,
      },
    };
  }

  static async getLatestSnapshotForAsset(
    assetId: bigint,
    maxMonth = DateTimeUtils.getMonthNumberFromTimestamp(),
    maxYear = DateTimeUtils.getYearFromTimestamp(),
    dbClient = prisma
  ): Promise<InvestAssetEvoSnapshot> {
    const result = await dbClient.$queryRaw`SELECT *
                                              FROM invest_asset_evo_snapshot
                                              WHERE invest_assets_asset_id = ${assetId}
                                                AND (year < ${maxYear} OR (year = ${maxYear} AND month <= ${maxMonth}))
                                              ORDER BY YEAR DESC, MONTH DESC
                                              LIMIT 1`;

    const snapshots = result as Array<InvestAssetEvoSnapshot>;
    if (!result || !Array.isArray(result) || snapshots.length < 1) return null;
    return snapshots[0];
  }

  private static calculateAssetAmountsWithROI(
    asset: Prisma.invest_assetsCreateInput,
    allSnapshots: Array<MonthlySnapshot>,
    allTransactions: TransactionFlowData[],
    includeYearly: boolean
  ): InvestAssetWithCalculatedAmounts {
    const assetId = asset.asset_id as bigint;
    const snapshots = allSnapshots.filter((item) => String(item.asset_id) === String(assetId));
    const snapshot = snapshots.at(-1);
    const valuationMode = (asset.valuation_mode ?? 'manual') as AssetValuationMode;
    // Cash-like and market-priced assets are valued by MyFin, so computed months count as valuations too.
    const observed = snapshots
      .filter(
        (item) =>
          item.valuation_source === 'observed' ||
          (isComputedValuationMode(valuationMode) && item.valuation_source === 'auto')
      )
      .at(-1);
    const investedValue = Number(snapshot?.invested_amount ?? 0);
    const withdrawnAmount = Number(snapshot?.withdrawn_amount ?? 0);
    const currentValue = Number(snapshot?.current_value ?? 0);
    const incomeAmount = Number(snapshot?.income_amount ?? 0);
    const costAmount = Number(snapshot?.cost_amount ?? 0);
    const assetTransactions = allTransactions.filter((t) => String(t.asset_id) === String(assetId));
    let fees = 0;
    let incomeFees = 0;
    let buyAmount = 0;
    let buyUnits = 0;
    let mixed = 0;
    for (const trx of assetTransactions) {
      const fee = Number(trx.fees_taxes_amount ?? 0);
      fees += fee;
      if (trx.trx_type === 'C') fees += cashAmount(trx);
      if (trx.trx_type === 'I' && !Number(trx.fees_taxes_units)) incomeFees += fee;
      if (trx.trx_type === 'B') {
        buyAmount += Number(trx.total_price);
        buyUnits += Number(trx.units);
      }
      if (
        (trx.trx_type === 'C' || trx.trx_type === 'I') &&
        Number(trx.units) > 0 &&
        Number(trx.total_price) > 0
      )
        mixed++;
    }
    const feesAndTaxes = fees / 100;
    const currentlyInvestedValue = Math.max(
      0,
      investedValue - withdrawnAmount - incomeAmount + incomeFees / 100
    );
    const pricePerUnit = buyUnits ? buyAmount / 100 / buyUnits : null;
    const units = Number(snapshot?.units ?? asset.units ?? 0);
    const observedUnits = observed?.observed_units ?? observed?.units;
    const soldOut =
      Math.abs(units) < UNIT_EPSILON &&
      currentValue > 0 &&
      assetTransactions.some((t) => Number(t.units) > 0);
    // A closed position valued at zero is settled, even if the last valuation was before the sale.
    const closedAtZero = Math.abs(units) < UNIT_EPSILON && currentValue === 0;
    const changed =
      !closedAtZero &&
      observed?.valuation_source === 'observed' &&
      observedUnits != null &&
      Math.abs(units - Number(observedUnits)) >= UNIT_EPSILON;
    const flows = ROICalculator.calculateROI(0, assetTransactions);
    // Calculate ROI
    const roi = InvestAssetService.calculateSingleAssetROI(assetTransactions, currentValue);
    const returnMetrics = InvestAssetService.calculateScopeReturnMetrics(
      assetTransactions,
      snapshots,
      currentValue,
      includeYearly
    );

    return {
      asset_id: assetId,
      name: asset.name,
      ticker: asset.ticker,
      type: asset.type,
      units: asset.units as number,
      broker: asset.broker,
      valuation_mode: valuationMode,
      price_symbol: (asset.price_symbol as string | null | undefined) ?? null,
      price_currency: (asset.price_currency as string | null | undefined) ?? null,
      price_status: (asset.price_status as string | null | undefined) ?? null,
      price_synced_at:
        asset.price_synced_at == null ? null : Number(asset.price_synced_at as bigint | number),
      // The investment account that follows this asset's value, if any
      account_id: (asset as { accounts_account_id?: bigint | null }).accounts_account_id ?? null,
      ...calculateHoldings(assetTransactions, currentValue),
      net_cash_invested: Number((flows.totalNetFlows - flows.totalIncome).toFixed(2)),
      mixed_transaction_count: mixed,
      last_valuation_month: observed
        ? `${observed.year}-${String(observed.month).padStart(2, '0')}`
        : null,
      valuation_warning: soldOut
        ? 'sold_out_with_value'
        : changed
          ? 'units_changed_since_valuation'
          : null,
      invested_value: investedValue,
      currently_invested_value: currentlyInvestedValue,
      withdrawn_amount: withdrawnAmount,
      current_value: currentValue,
      absolute_roi_value: roi.value,
      relative_roi_percentage: roi.percentage,
      price_per_unit: pricePerUnit,
      fees_taxes: feesAndTaxes,
      income_amount: incomeAmount,
      cost_amount: costAmount,
      return_metrics: returnMetrics,
    };
  }

  private static getSnapshotValueAtOrBefore(
    snapshots: Array<MonthlySnapshot>,
    maxMonth: number,
    maxYear: number
  ) {
    const latestByAsset = new Map<string, MonthlySnapshot>();

    for (const snapshot of snapshots) {
      if (snapshot.year < maxYear || (snapshot.year === maxYear && snapshot.month <= maxMonth)) {
        const assetId = snapshot.asset_id.toString();
        const latest = latestByAsset.get(assetId);
        if (
          !latest ||
          snapshot.year > latest.year ||
          (snapshot.year === latest.year && snapshot.month > latest.month)
        ) {
          latestByAsset.set(assetId, snapshot);
        }
      }
    }

    return [...latestByAsset.values()].reduce(
      (total, snapshot) => total + Number(snapshot.current_value ?? 0),
      0
    );
  }

  private static calculateScopeReturnMetrics(
    scopeTransactions: TransactionFlowData[],
    scopeSnapshots: Array<MonthlySnapshot>,
    currentValue: number,
    includeYearly = true
  ): AssetReturnMetrics {
    const currentYear = DateTimeUtils.getYearFromTimestamp();
    const currentMonth = DateTimeUtils.getMonthNumberFromTimestamp();
    const currentTimestamp = DateTimeUtils.getCurrentUnixTimestamp();
    const portfolioValueByMonth = buildPortfolioValueByMonth(scopeSnapshots);
    const currentYearStartTimestamp = DateTimeUtils.getUnixTimestampFromDate(
      new Date(currentYear, 0, 1)
    );
    const currentYearBeginningValue = InvestAssetService.getSnapshotValueAtOrBefore(
      scopeSnapshots,
      12,
      currentYear - 1
    );
    const currentYearTransactions = scopeTransactions.filter(
      (transaction) => Number(transaction.date_timestamp) >= currentYearStartTimestamp
    );
    const currentYearMetrics = InvestAssetService.withInvalidPortfolioReturn(
      calculatePeriodReturnMetrics({
        beginningValue: currentYearBeginningValue,
        endingValue: currentValue,
        transactions: currentYearTransactions,
        periodStartTimestamp: currentYearStartTimestamp,
        periodEndTimestamp: currentTimestamp,
        portfolioValueByMonth,
        holdingTransactions: scopeTransactions,
      }),
      InvestAssetService.getSnapshotDataIssues(scopeSnapshots, currentYear, scopeTransactions)
    );

    if (scopeSnapshots.length === 0 && scopeTransactions.length === 0 && currentValue <= 0) {
      return {
        ...(includeYearly ? { by_year: {} } : {}),
        current_year: currentYearMetrics,
        global: createEmptyReturnMetrics(),
      };
    }

    const firstSnapshot = scopeSnapshots[0];
    const periodStartFromSnapshots = firstSnapshot
      ? DateTimeUtils.getUnixTimestampFromDate(
          new Date(firstSnapshot.year, firstSnapshot.month - 1, 1)
        )
      : DateTimeUtils.getUnixTimestampFromDate(new Date(currentYear, currentMonth - 1, 1));
    const firstTransactionTimestamp = scopeTransactions.reduce(
      (earliestTimestamp, transaction) =>
        Math.min(earliestTimestamp, Number(transaction.date_timestamp)),
      periodStartFromSnapshots
    );
    const globalStartTimestamp =
      scopeTransactions.length > 0 ? firstTransactionTimestamp : periodStartFromSnapshots;
    const firstActivityYear = DateTimeUtils.getYearFromTimestamp(globalStartTimestamp);
    const byYear: Record<number, YearlyAssetReturn> = {};

    for (let year = firstActivityYear; includeYearly && year <= currentYear; year++) {
      const isCurrentYear = year === currentYear;
      const periodStartTimestamp = DateTimeUtils.getUnixTimestampFromDate(new Date(year, 0, 1));
      const periodEndTimestamp = isCurrentYear
        ? currentTimestamp
        : DateTimeUtils.getUnixTimestampFromDate(new Date(year, 11, 31, 23, 59, 59));
      const beginningValue = InvestAssetService.getSnapshotValueAtOrBefore(
        scopeSnapshots,
        12,
        year - 1
      );
      const endingValue = isCurrentYear
        ? currentValue
        : InvestAssetService.getSnapshotValueAtOrBefore(scopeSnapshots, 12, year);
      const yearTransactions = scopeTransactions.filter((transaction) => {
        const timestamp = Number(transaction.date_timestamp);
        return timestamp >= periodStartTimestamp && timestamp <= periodEndTimestamp;
      });

      byYear[year] = {
        beginning_value: beginningValue,
        ending_value: endingValue,
        return_metrics: InvestAssetService.withInvalidPortfolioReturn(
          calculatePeriodReturnMetrics({
            beginningValue,
            endingValue,
            transactions: yearTransactions,
            periodStartTimestamp,
            periodEndTimestamp,
            portfolioValueByMonth,
            holdingTransactions: scopeTransactions,
          }),
          InvestAssetService.getSnapshotDataIssues(scopeSnapshots, year, scopeTransactions)
        ),
      };
    }

    return {
      ...(includeYearly ? { by_year: byYear } : {}),
      current_year: currentYearMetrics,
      global: InvestAssetService.withInvalidPortfolioReturn(
        calculatePeriodReturnMetrics({
          beginningValue: 0,
          endingValue: currentValue,
          transactions: scopeTransactions.filter(
            (transaction) => Number(transaction.date_timestamp) >= globalStartTimestamp
          ),
          periodStartTimestamp: globalStartTimestamp,
          periodEndTimestamp: currentTimestamp,
          portfolioValueByMonth,
          holdingTransactions: scopeTransactions,
        }),
        InvestAssetService.getSnapshotDataIssues(scopeSnapshots)
      ),
    };
  }

  private static calculateAssetsWithROI(
    assets: Prisma.invest_assetsCreateInput[],
    monthlySnapshots: MonthlySnapshot[],
    allTransactions: TransactionFlowData[],
    includeYearly: boolean
  ): InvestAssetWithCalculatedAmounts[] {
    const calculatedAssets = assets.map((asset) =>
      InvestAssetService.calculateAssetAmountsWithROI(
        asset,
        monthlySnapshots,
        allTransactions,
        includeYearly
      )
    );

    return calculatedAssets.sort(
      (left, right) => (right.current_value ?? 0) - (left.current_value ?? 0)
    );
  }

  static async getAllAssetsForUser(
    userId: bigint,
    dbClient = prisma
  ): Promise<Array<InvestAssetWithCalculatedAmounts>> {
    return performDatabaseRequest(async (prismaTx) => {
      const assets = await prismaTx.invest_assets.findMany({
        where: {
          users_user_id: userId,
        },
      });

      // Fetch snapshots and transactions once for all assets (performance optimization)
      const monthlySnapshots = await InvestAssetService.getAllAssetSnapshotsForUser(
        userId,
        prismaTx
      );

      const periodEndTimestamp = DateTimeUtils.getCurrentUnixTimestamp();
      const allTransactions =
        (await InvestTransactionsService.getAllTransactionsForUserBetweenDates(
          userId,
          0,
          periodEndTimestamp,
          prismaTx
        )) as TransactionFlowData[];

      return InvestAssetService.calculateAssetsWithROI(
        assets,
        monthlySnapshots,
        allTransactions,
        false
      );
    }, dbClient);
  }

  static async createAsset(userId: bigint, asset: Asset, dbClient = prisma) {
    return dbClient.invest_assets.create({
      data: {
        name: asset.name,
        ticker: asset.ticker,
        units: asset.units ?? 0,
        type: asset.type,
        broker: asset.broker,
        valuation_mode: asset.valuation_mode ?? 'manual',
        price_symbol: asset.price_symbol,
        price_currency: asset.price_currency,
        price_status: asset.price_status,
        price_synced_at: asset.price_synced_at,
        price_linked_at: asset.price_linked_at,
        created_at: DateTimeUtils.getCurrentUnixTimestamp(),
        updated_at: DateTimeUtils.getCurrentUnixTimestamp(),
        users_user_id: userId,
      },
    });
  }

  static async updateAsset(userId: bigint, asset: Asset, dbClient = prisma) {
    return dbClient.invest_assets.update({
      where: {
        users_user_id: userId,
        asset_id: asset.assetId,
      },
      data: {
        name: asset.name,
        ticker: asset.ticker,
        units: asset.units,
        type: asset.type,
        broker: asset.broker,
        valuation_mode: asset.valuation_mode,
        price_symbol: asset.price_symbol,
        price_currency: asset.price_currency,
        price_status: asset.price_status,
        price_synced_at: asset.price_synced_at,
        price_linked_at: asset.price_linked_at,
        updated_at: DateTimeUtils.getCurrentUnixTimestamp(),
      },
    });
  }

  /** The valuation mode and market link of a user's asset. Not the user's asset: notAuthorized. */
  static async getPriceLink(userId: bigint, assetId: bigint, dbClient = prisma) {
    const asset = await dbClient.invest_assets.findFirst({
      where: { users_user_id: userId, asset_id: assetId },
      select: { valuation_mode: true, price_symbol: true, price_linked_at: true },
    });
    if (!asset) throw APIError.notAuthorized();
    return asset;
  }

  static async doesAssetBelongToUser(userId: bigint, assetId: bigint, dbClient = prisma) {
    const result = await dbClient.invest_assets.findFirst({
      where: {
        users_user_id: userId,
        asset_id: assetId,
      },
    });

    return result !== null;
  }

  static async performUpdateAssetValue(
    month: number,
    year: number,
    assetId: bigint,
    units: number | Prisma.Decimal,
    withdrawnAmount: number,
    newValue: number,
    valuationSource: 'observed' | 'carried' | 'auto',
    dbClient = prisma,
    replaceTyped = false,
    /** The market close behind the value. Stored even on typed months, which keep their value. */
    priceUsed: number | null = null
  ) {
    // Typed values (observed, legacy) win over computed ones: 'auto' only replaces them when asked to.
    // Carried and observed writes keep their original behaviour, so manual assets are unaffected.
    const keepsTyped = valuationSource === 'auto' && !replaceTyped;
    const isAuto = valuationSource === 'auto';
    const latestSnapshot = await InvestAssetService.getLatestSnapshotForAsset(
      assetId,
      month,
      year,
      dbClient
    );
    return dbClient.$queryRaw`INSERT INTO invest_asset_evo_snapshot (month, year, units, invested_amount, current_value,
                                                                       invest_assets_asset_id, created_at, updated_at,
                                                                       withdrawn_amount, income_amount, cost_amount,
                                                                       valuation_source, observed_units, price_used)
                                VALUES (${month}, ${year}, ${latestSnapshot?.units ?? units}, ${
                                  latestSnapshot?.invested_amount ?? 0
                                },
                                        ${ConvertUtils.convertFloatToBigInteger(
                                          newValue
                                        )}, ${assetId},
                                        ${DateTimeUtils.getCurrentUnixTimestamp()},
                                        ${DateTimeUtils.getCurrentUnixTimestamp()},
                                        ${
                                          withdrawnAmount
                                            ? ConvertUtils.convertFloatToBigInteger(
                                                Number(withdrawnAmount)
                                              )
                                            : 0
                                        },
                                        ${latestSnapshot?.income_amount ?? 0},
                                        ${latestSnapshot?.cost_amount ?? 0},
                                        ${valuationSource}, ${valuationSource === 'observed' ? (latestSnapshot?.units ?? units) : null}, ${priceUsed})
                                ON DUPLICATE KEY UPDATE current_value = IF(${keepsTyped} AND valuation_source IN ('observed', 'legacy'), current_value, ${ConvertUtils.convertFloatToBigInteger(
                                  newValue
                                )}),
                                                        observed_units = IF(${valuationSource} = 'observed', units, IF(${isAuto} AND NOT (${keepsTyped} AND valuation_source IN ('observed', 'legacy')), NULL, observed_units)),
                                                        valuation_source = IF(${keepsTyped} AND valuation_source IN ('observed', 'legacy'), valuation_source, IF(valuation_source = 'observed' AND ${valuationSource} = 'carried', valuation_source, ${valuationSource})),
                                                        price_used = IF(${priceUsed} IS NULL, price_used, ${priceUsed}),
                                                        updated_at    = ${DateTimeUtils.getCurrentUnixTimestamp()}`;
  }

  static async updateAssetValue(
    userId: bigint,
    assetId: bigint,
    newValue: number,
    month: number,
    year: number,
    createBuffer = true,
    dbClient = prisma
  ) {
    const units = (
      await dbClient.invest_assets.findFirst({
        where: { users_user_id: userId, asset_id: assetId },
        select: { units: true },
      })
    ).units;
    const withdrawnAmountRaw =
      (await InvestAssetService.getLatestSnapshotForAsset(assetId, month, year, dbClient))
        ?.withdrawn_amount ?? 0;
    const withdrawnAmount = ConvertUtils.convertBigIntegerToFloat(withdrawnAmountRaw as bigint);
    await InvestAssetService.performUpdateAssetValue(
      month,
      year,
      assetId,
      units,
      withdrawnAmount as number,
      newValue,
      'observed',
      dbClient
    );

    const bufferPromises = [];
    if (createBuffer) {
      // Snapshot next 6 months also, to create a buffer (in case no more snapshots are added till then)
      let nextMonth: { month: number; year: number };
      for (let i = 0; i < 6; i++) {
        nextMonth = DateTimeUtils.incrementMonthByX(month, year, i + 1);
        bufferPromises.push(
          InvestAssetService.performUpdateAssetValue(
            nextMonth.month,
            nextMonth.year,
            assetId,
            units,
            withdrawnAmount as number,
            newValue,
            'carried',
            dbClient
          )
        );
      }
    }

    await Promise.all(bufferPromises);
  }

  static async updateCurrentAssetValue(
    userId: bigint,
    assetId: bigint,
    newValue: number,
    month = DateTimeUtils.getMonthNumberFromTimestamp(),
    year = DateTimeUtils.getYearFromTimestamp(),
    dbClient = undefined
  ) {
    return performDatabaseRequest(async (prismaTx) => {
      if (!(await InvestAssetService.doesAssetBelongToUser(userId, assetId, prismaTx))) {
        throw APIError.notAuthorized();
      }
      const isCurrentDate =
        month === DateTimeUtils.getMonthNumberFromTimestamp() &&
        year === DateTimeUtils.getYearFromTimestamp();

      await InvestAssetService.updateAssetValue(
        userId,
        assetId,
        newValue,
        month,
        year,
        isCurrentDate,
        prismaTx
      );
    }, dbClient);
  }

  private static async getCashValuationData(assetId: bigint, dbClient = prisma) {
    const transactions = (
      await InvestAssetService.getAllTransactionsForAssetBetweenDates(
        assetId,
        0,
        DateTimeUtils.getCurrentUnixTimestamp() + 1,
        dbClient
      )
    ).map(
      (trx): TransactionFlowData => ({
        transaction_id: trx.transaction_id,
        asset_id: trx.invest_assets_asset_id,
        date_timestamp: trx.date_timestamp,
        trx_type: trx.type,
        total_price: trx.total_price,
        units: Number(trx.units ?? 0),
        fees_taxes_amount: trx.fees_taxes_amount,
        fees_taxes_units: Number(trx.fees_taxes_units ?? 0),
      })
    );
    const existing: ExistingValuation[] = (
      await dbClient.invest_asset_evo_snapshot.findMany({
        where: { invest_assets_asset_id: assetId },
        select: { month: true, year: true, current_value: true, valuation_source: true },
      })
    ).map((row) => ({
      month: row.month,
      year: row.year,
      current_value: Number(row.current_value),
      valuation_source: row.valuation_source as ValuationSource,
    }));
    return { transactions, existing };
  }

  /**
   * The month-end values a cash-like asset gets from its transactions, from the month of its first
   * transaction to the current month, next to the values it has now. Nothing is written.
   */
  static async getCashValuationPreview(
    userId: bigint,
    assetId: bigint,
    replaceTyped = false,
    dbClient = undefined
  ): Promise<CashValuationPreview> {
    return performDatabaseRequest(async (prismaTx) => {
      if (!(await InvestAssetService.doesAssetBelongToUser(userId, assetId, prismaTx))) {
        throw APIError.notAuthorized();
      }
      return InvestAssetService.buildCashValuationPreview(assetId, replaceTyped, prismaTx);
    }, dbClient);
  }

  private static async buildCashValuationPreview(
    assetId: bigint,
    replaceTyped: boolean,
    dbClient = prisma
  ): Promise<CashValuationPreview> {
    const { transactions, existing } = await InvestAssetService.getCashValuationData(
      assetId,
      dbClient
    );
    const firstTimestamp = transactions[0]?.date_timestamp;
    if (firstTimestamp == null) {
      return {
        asset_id: assetId,
        first_month: null,
        first_year: null,
        months: [],
        add_count: 0,
        replace_count: 0,
        keep_count: 0,
        typed_count: 0,
        current_value: null,
      };
    }

    const firstMonth = DateTimeUtils.getMonthNumberFromTimestamp(Number(firstTimestamp));
    const firstYear = DateTimeUtils.getYearFromTimestamp(Number(firstTimestamp));
    const months = calculateCashValuation({
      transactions,
      existing,
      fromMonth: firstMonth,
      fromYear: firstYear,
      toMonth: DateTimeUtils.getMonthNumberFromTimestamp(),
      toYear: DateTimeUtils.getYearFromTimestamp(),
      replaceTyped,
    });
    const count = (result: CashValuationMonth['result']) =>
      months.filter((month) => month.result === result).length;
    return {
      asset_id: assetId,
      first_month: firstMonth,
      first_year: firstYear,
      months,
      add_count: count('add'),
      replace_count: count('replace'),
      keep_count: count('keep'),
      typed_count: months.filter(
        (month) => month.current_source === 'observed' || month.current_source === 'legacy'
      ).length,
      current_value: months.at(-1)?.computed_value ?? null,
    };
  }

  /**
   * Writes the computed months of a cash-like or market-priced asset, through performUpdateAssetValue
   * so typed values are only replaced when replaceTyped is set. Months after the current one that
   * already exist (the buffer) carry the latest value. Returns how many months were written.
   */
  static async writeComputedValuation(
    assetId: bigint,
    months: ComputedValuationMonth[],
    {
      replaceTyped = false,
      onlyChanged = false,
      firstActivityMonthIndex = Number.NEGATIVE_INFINITY,
    }: { replaceTyped?: boolean; onlyChanged?: boolean; firstActivityMonthIndex?: number },
    dbClient = prisma
  ) {
    let written = 0;
    let added = false;
    for (const month of months) {
      if (month.result === 'keep') continue;
      // No new rows before the first transaction (e.g. after it was deleted).
      if (
        month.result === 'add' &&
        getMonthIndex(month.year, month.month) < firstActivityMonthIndex
      )
        continue;
      if (
        onlyChanged &&
        month.current_source === 'auto' &&
        Math.abs((month.current_value ?? 0) - month.computed_value) < 0.005
      )
        continue;
      // A new row's amounts are rebuilt from the transactions below, so units and withdrawn can be 0 here.
      await InvestAssetService.performUpdateAssetValue(
        month.month,
        month.year,
        assetId,
        0,
        0,
        month.computed_value,
        'auto',
        dbClient,
        replaceTyped,
        month.price_used ?? null
      );
      written++;
      if (month.result === 'add') added = true;
    }

    const last = months.at(-1);
    if (last) {
      const latestValue =
        last.result === 'keep' ? (last.current_value ?? last.computed_value) : last.computed_value;
      const bufferRows = await dbClient.invest_asset_evo_snapshot.findMany({
        where: {
          invest_assets_asset_id: assetId,
          valuation_source: { in: ['carried', 'generated', 'auto'] },
          OR: [{ year: { gt: last.year } }, { year: last.year, month: { gt: last.month } }],
        },
        select: { month: true, year: true, current_value: true, withdrawn_amount: true },
      });
      for (const row of bufferRows) {
        if (Math.abs(Number(row.current_value) / 100 - latestValue) < 0.005) continue;
        await InvestAssetService.performUpdateAssetValue(
          row.month,
          row.year,
          assetId,
          0,
          ConvertUtils.convertBigIntegerToFloat(row.withdrawn_amount) as number,
          latestValue,
          'carried',
          dbClient
        );
      }
    }

    // New rows took their amounts from the month before; bring them in line with the transactions.
    if (added) await InvestAssetService.rebuildSnapshotAmounts(assetId, dbClient);
    return written;
  }

  static async rebuildSnapshotAmounts(assetId: bigint, dbClient = prisma) {
    return InvestAssetService.rewriteSnapshotsAfterMonth(
      assetId,
      0,
      0,
      {
        month: 0,
        year: 0,
        units: new Decimal(0),
        invested_amount: 0,
        current_value: 0,
        invest_assets_asset_id: assetId,
        created_at: 0,
        updated_at: 0,
        withdrawn_amount: 0,
        income_amount: 0,
        cost_amount: 0,
        fees_taxes: 0,
      },
      0,
      dbClient
    );
  }

  /** Writes the values a cash-like asset gets from its transactions, as shown by the preview. */
  static async applyCashValuation(
    userId: bigint,
    assetId: bigint,
    replaceTyped = false,
    dbClient = undefined
  ) {
    return performDatabaseRequest(
      async (prismaTx) => {
        const asset = await prismaTx.invest_assets.findFirst({
          where: { users_user_id: userId, asset_id: assetId },
          select: { valuation_mode: true },
        });
        if (!asset) throw APIError.notAuthorized();
        if (asset.valuation_mode !== 'cash') {
          throw APIError.notAcceptable('Only cash-like assets get their value from transactions.');
        }
        const preview = await InvestAssetService.buildCashValuationPreview(
          assetId,
          replaceTyped,
          prismaTx
        );
        const written = await InvestAssetService.writeComputedValuation(
          assetId,
          preview.months,
          { replaceTyped },
          prismaTx
        );
        return { ...preview, months_written: written };
      },
      dbClient,
      { timeout: 120_000 }
    );
  }

  /**
   * Drops the value the user typed for a month of a cash-like asset: the month goes back to the
   * value worked out from the transactions, and the months after it are recalculated.
   */
  static async useCalculatedValue(
    userId: bigint,
    assetId: bigint,
    month: number,
    year: number,
    dbClient = undefined
  ) {
    return performDatabaseRequest(
      async (prismaTx) => {
        const asset = await prismaTx.invest_assets.findFirst({
          where: { users_user_id: userId, asset_id: assetId },
          select: { valuation_mode: true },
        });
        if (!asset) throw APIError.notAuthorized();
        if (asset.valuation_mode !== 'cash') {
          throw APIError.notAcceptable('Only cash-like assets get their value from transactions.');
        }
        const updated = await prismaTx.invest_asset_evo_snapshot.updateMany({
          where: { invest_assets_asset_id: assetId, month, year },
          data: {
            valuation_source: 'auto',
            observed_units: null,
            updated_at: DateTimeUtils.getCurrentUnixTimestamp(),
          },
        });
        if (updated.count === 0) {
          throw APIError.notFound('Investment value snapshot not found.');
        }
        await InvestAssetService.recalculateCashValuationFrom(
          assetId,
          DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1)),
          prismaTx
        );
      },
      dbClient,
      { timeout: 60_000 }
    );
  }

  /**
   * After a transaction of a cash-like asset is added, edited or deleted, works its value out again
   * from that month to the current month. Typed months are kept and later months carry on from them.
   * Does nothing for manual assets.
   */
  static async recalculateCashValuationFrom(
    assetId: bigint,
    fromTimestamp: bigint | number,
    dbClient = prisma
  ) {
    const asset = await dbClient.invest_assets.findUnique({
      where: { asset_id: assetId },
      select: { valuation_mode: true },
    });
    if (asset?.valuation_mode !== 'cash') return 0;

    const { transactions, existing } = await InvestAssetService.getCashValuationData(
      assetId,
      dbClient
    );
    const currentMonth = DateTimeUtils.getMonthNumberFromTimestamp();
    const currentYear = DateTimeUtils.getYearFromTimestamp();
    let fromMonth = DateTimeUtils.getMonthNumberFromTimestamp(Number(fromTimestamp));
    let fromYear = DateTimeUtils.getYearFromTimestamp(Number(fromTimestamp));
    const firstTimestamp = transactions[0]?.date_timestamp;
    const firstActivityMonthIndex =
      firstTimestamp == null
        ? Number.POSITIVE_INFINITY
        : getMonthIndexFromTimestamp(Number(firstTimestamp));
    if (getMonthIndex(fromYear, fromMonth) > getMonthIndex(currentYear, currentMonth)) return 0;
    if (getMonthIndex(fromYear, fromMonth) < firstActivityMonthIndex && firstTimestamp != null) {
      // Months before the first transaction stay as they are, unless they were computed.
      const hasComputedBefore = existing.some(
        (row) =>
          row.valuation_source === 'auto' &&
          getMonthIndex(row.year, row.month) >= getMonthIndex(fromYear, fromMonth) &&
          getMonthIndex(row.year, row.month) < firstActivityMonthIndex
      );
      if (!hasComputedBefore) {
        fromMonth = DateTimeUtils.getMonthNumberFromTimestamp(Number(firstTimestamp));
        fromYear = DateTimeUtils.getYearFromTimestamp(Number(firstTimestamp));
      }
    }

    const previous = DateTimeUtils.decrementMonthByX(fromMonth, fromYear, 1);
    const startSnapshot = await InvestAssetService.getLatestSnapshotForAsset(
      assetId,
      previous.month,
      previous.year,
      dbClient
    );
    const months = calculateCashValuation({
      transactions,
      existing,
      fromMonth,
      fromYear,
      toMonth: currentMonth,
      toYear: currentYear,
      startValue: Number(startSnapshot?.current_value ?? 0),
    }).filter(
      // Before the first transaction only computed months are brought back to zero.
      (month) =>
        getMonthIndex(month.year, month.month) >= firstActivityMonthIndex ||
        month.current_source === 'auto'
    );
    return InvestAssetService.writeComputedValuation(
      assetId,
      months,
      { onlyChanged: true, firstActivityMonthIndex },
      dbClient
    );
  }

  static async deleteAssetValueSnapshot(
    userId: bigint,
    assetId: bigint,
    month: number,
    year: number,
    dbClient = undefined
  ) {
    return performDatabaseRequest(async (prismaTx) => {
      if (!(await InvestAssetService.doesAssetBelongToUser(userId, assetId, prismaTx))) {
        throw APIError.notAuthorized();
      }

      const deleted = await prismaTx.invest_asset_evo_snapshot.deleteMany({
        where: {
          invest_assets_asset_id: assetId,
          month,
          year,
        },
      });

      if (deleted.count === 0) {
        throw APIError.notFound('Investment value snapshot not found.');
      }
    }, dbClient);
  }

  static async getAllAssetSnapshotsForUser(
    userId: bigint,
    dbClient = prisma
  ): Promise<Array<MonthlySnapshot>> {
    const rawSnapshots = (await dbClient.$queryRaw`SELECT invest_asset_evo_snapshot.month,
                                invest_asset_evo_snapshot.year,
                                invest_asset_evo_snapshot.units,
                                (invested_amount / 100) as 'invested_amount',
                                (current_value / 100)   as 'current_value',
                                (withdrawn_amount / 100) as 'withdrawn_amount',
                                (income_amount / 100) as 'income_amount',
                                (cost_amount / 100) as 'cost_amount',
                                (fees_taxes / 100) as 'fees_taxes',
                                invest_asset_evo_snapshot.invest_assets_asset_id as 'asset_id',
                                name                    as 'asset_name',
                                ticker                  as 'asset_ticker',
                                broker                  as 'asset_broker',
                                invest_asset_evo_snapshot.valuation_source,
                                invest_asset_evo_snapshot.observed_units,
                                invest_asset_evo_snapshot.price_used,
                                invest_assets.created_at as 'asset_created_at',
                                first_transaction.first_transaction_timestamp
                         FROM invest_asset_evo_snapshot
                                  INNER JOIN invest_assets ON invest_assets.asset_id = invest_assets_asset_id
                                  LEFT JOIN (
                                    SELECT invest_assets_asset_id, MIN(date_timestamp) as first_transaction_timestamp
                                    FROM invest_transactions
                                    GROUP BY invest_assets_asset_id
                                  ) first_transaction ON first_transaction.invest_assets_asset_id = invest_assets.asset_id
                         WHERE users_user_id = ${userId}
                           AND (invest_asset_evo_snapshot.year < ${DateTimeUtils.getYearFromTimestamp()} OR (invest_asset_evo_snapshot.year = ${DateTimeUtils.getYearFromTimestamp()} AND invest_asset_evo_snapshot.month <= ${DateTimeUtils.getMonthNumberFromTimestamp()}))
                         ORDER BY invest_asset_evo_snapshot.year ASC, invest_asset_evo_snapshot.month ASC;`) as Array<RawMonthlySnapshot>;

    if (!rawSnapshots || rawSnapshots.length === 0) return [];

    const snapshotsByKey = new Map(
      rawSnapshots.map((snapshot) => [
        `${snapshot.asset_id.toString()}-${snapshot.year}-${snapshot.month}`,
        snapshot,
      ])
    );
    const validatedSnapshots = rawSnapshots.map((rawSnapshot): MonthlySnapshot => {
      const {
        asset_created_at: assetCreatedAt,
        first_transaction_timestamp: firstTransactionTimestamp,
        ...snapshot
      } = rawSnapshot;
      const reasons: SnapshotValidationReason[] = [];
      const firstActivityTimestamp = firstTransactionTimestamp ?? assetCreatedAt;
      const snapshotMonthIndex = getMonthIndex(snapshot.year, snapshot.month);

      if (snapshotMonthIndex < getMonthIndexFromTimestamp(firstActivityTimestamp)) {
        reasons.push('before_first_activity');
      }

      if (
        snapshot.valuation_source !== 'observed' &&
        snapshot.valuation_source !== 'auto' &&
        Number(snapshot.current_value) === 0 &&
        Number(snapshot.units) > 0 &&
        Number(snapshot.invested_amount) > 0
      ) {
        reasons.push('missing_valuation');
      }

      if (snapshot.valuation_source === 'legacy' && snapshot.month === 1) {
        const decemberSnapshot = snapshotsByKey.get(
          `${snapshot.asset_id.toString()}-${snapshot.year}-12`
        );
        if (
          decemberSnapshot &&
          Number(snapshot.current_value) === Number(decemberSnapshot.current_value) &&
          (Number(snapshot.units) !== Number(decemberSnapshot.units) ||
            Number(snapshot.invested_amount) !== Number(decemberSnapshot.invested_amount))
        ) {
          reasons.push('possible_rollover_corruption');
        }
      }

      const validationStatus: SnapshotValidationStatus = reasons.includes('before_first_activity')
        ? 'invalid'
        : reasons.includes('missing_valuation')
          ? 'needs_valuation'
          : reasons.length > 0
            ? 'suspicious'
            : 'valid';

      return {
        ...snapshot,
        price_used: snapshot.price_used == null ? null : Number(snapshot.price_used),
        valuation_source: snapshot.valuation_source ?? 'legacy',
        validation_status: validationStatus,
        validation_reasons: reasons,
      };
    });

    const filledSnapshots: MonthlySnapshot[] = [];
    const lastKnownAssetStates = new Map<string, MonthlySnapshot>();

    const firstSnapshot = validatedSnapshots[0];
    let loopMonth = firstSnapshot.month;
    let loopYear = firstSnapshot.year;

    const currentYear = DateTimeUtils.getYearFromTimestamp();
    const currentMonth = DateTimeUtils.getMonthNumberFromTimestamp();

    let rawIndex = 0;

    // Loop through every month from first snapshot's date up to current date
    while (loopYear < currentYear || (loopYear === currentYear && loopMonth <= currentMonth)) {
      // 1. Update states with any actual snapshots for this month
      while (
        rawIndex < validatedSnapshots.length &&
        validatedSnapshots[rawIndex].year === loopYear &&
        validatedSnapshots[rawIndex].month === loopMonth
      ) {
        const snap = validatedSnapshots[rawIndex];
        lastKnownAssetStates.set(snap.asset_id.toString(), snap);
        rawIndex++;
      }

      // 2. Add carried-over (or fresh) states for this month
      for (const snap of lastKnownAssetStates.values()) {
        const isOriginalSnapshotMonth = snap.month === loopMonth && snap.year === loopYear;
        if (snap.validation_reasons.includes('before_first_activity') && !isOriginalSnapshotMonth) {
          continue;
        }

        const validationReasons = isOriginalSnapshotMonth
          ? snap.validation_reasons
          : snap.validation_reasons.filter((reason) => reason === 'missing_valuation');
        const validationStatus: SnapshotValidationStatus = validationReasons.includes(
          'missing_valuation'
        )
          ? 'needs_valuation'
          : 'valid';

        filledSnapshots.push({
          ...snap,
          month: loopMonth,
          year: loopYear,
          valuation_source: isOriginalSnapshotMonth ? snap.valuation_source : 'carried',
          validation_status: isOriginalSnapshotMonth ? snap.validation_status : validationStatus,
          validation_reasons: validationReasons,
        });
      }

      // Move to next month
      const nextDate = DateTimeUtils.incrementMonthByX(loopMonth, loopYear, 1);
      loopMonth = nextDate.month;
      loopYear = nextDate.year;
    }

    return filledSnapshots;
  }

  static async getTotalInvestmentValueAtDate(
    userId: bigint,
    maxMonth = DateTimeUtils.getMonthNumberFromTimestamp(),
    maxYear = DateTimeUtils.getYearFromTimestamp(),
    dbClient = prisma
  ) {
    const userAssets = await dbClient.invest_assets.findMany({
      where: { users_user_id: userId },
      select: { asset_id: true },
    });

    const snapshots = await Promise.all(
      userAssets.map((asset) =>
        InvestAssetService.getLatestSnapshotForAsset(asset.asset_id, maxMonth, maxYear, dbClient)
      )
    );

    let totalValue = BigInt(0);
    for (const snapshot of snapshots) {
      if (snapshot?.current_value) {
        totalValue += BigInt(snapshot.current_value);
      }
    }

    return totalValue;
  }
  /**
   * Calculate ROI by year using simple ROI formula
   * ROI = (Current Value - Money Out + Money In) / Money Out
   *
   * @param userId User ID
   * @param initialYear First year to calculate from
   * @param dbClient Database client
   * @returns Record of yearly ROI data
   */
  static async getCombinedROIByYear(
    userId: bigint,
    initialYear: number,
    dbClient = undefined,
    prefetchedTransactions?: TransactionFlowData[],
    prefetchedSnapshots?: MonthlySnapshot[]
  ): Promise<Record<number, YearlyROI>> {
    return performDatabaseRequest(async (prismaTx) => {
      const roiByYear: Record<number, YearlyROI> = {};
      const currentYear = DateTimeUtils.getYearFromTimestamp();

      // Fetch all transactions for the entire period once (more efficient than per-year queries)

      const periodEndTimestamp = DateTimeUtils.getCurrentUnixTimestamp();
      const allTransactions =
        prefetchedTransactions ??
        ((await InvestTransactionsService.getAllTransactionsForUserBetweenDates(
          userId,
          0,
          periodEndTimestamp,
          prismaTx
        )) as TransactionFlowData[]);
      const monthlySnapshots =
        prefetchedSnapshots ??
        (await InvestAssetService.getAllAssetSnapshotsForUser(userId, prismaTx));
      const portfolioValueByMonth = buildPortfolioValueByMonth(monthlySnapshots);

      let yearInLoop = initialYear;
      while (yearInLoop <= currentYear) {
        const isCurrentYear = yearInLoop === currentYear;
        const maxMonth = isCurrentYear ? DateTimeUtils.getMonthNumberFromTimestamp() : 12;

        const enableLogging = false;

        // Get beginning value (end of previous year)
        const beginningValue = InvestAssetService.getSnapshotValueAtOrBefore(
          monthlySnapshots,
          12,
          yearInLoop - 1
        );
        if (enableLogging) Logger.addLog(`Beginning value 2026: ${beginningValue}`);
        // Get ending value (end of current period)
        const endingValue = InvestAssetService.getSnapshotValueAtOrBefore(
          monthlySnapshots,
          maxMonth,
          yearInLoop
        );
        if (enableLogging) Logger.addLog(`Ending value ${maxMonth}/${yearInLoop}: ${endingValue}`);
        // Calculate period timestamps for this year
        const yearStartTimestamp = DateTimeUtils.getUnixTimestampFromDate(
          new Date(yearInLoop, 0, 1)
        );
        const yearEndTimestamp = isCurrentYear
          ? DateTimeUtils.getCurrentUnixTimestamp()
          : DateTimeUtils.getUnixTimestampFromDate(new Date(yearInLoop, 11, 31, 23, 59, 59));

        // Filter transactions for this year
        const yearTransactions = allTransactions.filter((trx) => {
          const timestamp = Number(trx.date_timestamp);
          return timestamp >= yearStartTimestamp && timestamp <= yearEndTimestamp;
        });

        // Calculate simple ROI for this year
        const yearlyROI = InvestAssetService.calculateYearlyROI(
          beginningValue,
          endingValue,
          yearTransactions
        );
        let returnMetrics = calculatePeriodReturnMetrics({
          beginningValue,
          endingValue,
          transactions: yearTransactions,
          periodStartTimestamp: yearStartTimestamp,
          periodEndTimestamp: yearEndTimestamp,
          portfolioValueByMonth,
          holdingTransactions: allTransactions,
        });
        const snapshotIssues = InvestAssetService.getSnapshotDataIssues(
          monthlySnapshots,
          yearInLoop,
          allTransactions
        );
        returnMetrics = InvestAssetService.withInvalidPortfolioReturn(
          returnMetrics,
          snapshotIssues
        );
        if (enableLogging) Logger.addLog('Transactions in year:');
        if (enableLogging) Logger.addStringifiedLog(yearTransactions);
        if (enableLogging) Logger.addLog('roi result: ');
        if (enableLogging) Logger.addStringifiedLog(yearlyROI);
        roiByYear[yearInLoop] = {
          roi_percentage: yearlyROI.roiPercentage * 100,
          roi_value: yearlyROI.roiValue,
          beginning_value: beginningValue,
          ending_value: endingValue,
          total_net_flows: yearlyROI.totalNetFlows,
          total_inflow: yearlyROI.totalMoneyOut,
          total_outflow: yearlyROI.totalMoneyIn,
          value_total_amount: endingValue,
          contributions: returnMetrics.cash_flows.contributions,
          withdrawals: returnMetrics.cash_flows.withdrawals,
          return_metrics: returnMetrics,
        };

        yearInLoop++;
      }

      return roiByYear;
    }, dbClient);
  }

  /**
   * Calculate yearly ROI considering beginning value, ending value, and transactions
   * ROI Value = Ending Value + Income - Beginning Value - Net Flows
   * ROI Percentage = ROI Value / (Beginning Value + Money Out)
   */
  private static calculateYearlyROI(
    beginningValue: number,
    endingValue: number,
    transactions: TransactionFlowData[]
  ): {
    roiPercentage: number;
    roiValue: number;
    totalNetFlows: number;
    totalMoneyOut: number;
    totalMoneyIn: number;
  } {
    const { totalNetFlows, totalMoneyOut, totalMoneyIn, totalIncome } = ROICalculator.calculateROI(
      0,
      transactions
    );

    // ROI Value = Ending + Income - Beginning - Net Flows
    // Income is added because it's a return that was received externally (not in endingValue)
    const roiValue = endingValue + totalIncome - beginningValue - totalNetFlows;

    // Cost basis for ROI percentage = Beginning Value + New Money Invested
    const costBasis = beginningValue + totalMoneyOut;

    // ROI Percentage = ROI Value / Cost Basis
    const roiPercentage = costBasis > 0 ? roiValue / costBasis : 0;

    return { roiPercentage, roiValue, totalNetFlows, totalMoneyOut, totalMoneyIn };
  }

  /**
   * Get comprehensive investment statistics for a user
   *
   * @param userId User ID
   * @param dbClient Database client
   * @returns Calculated asset statistics
   */
  static async getAssetStatsForUser(
    userId: bigint,
    dbClient = undefined
  ): Promise<CalculatedAssetStats> {
    return performDatabaseRequest(async (prismaTx) => {
      // Fetch all base data upfront
      const assets = await prismaTx.invest_assets.findMany({
        where: { users_user_id: userId },
      });
      const monthlySnapshots: Array<MonthlySnapshot> =
        await InvestAssetService.getAllAssetSnapshotsForUser(userId, prismaTx);
      const allTransactions =
        (await InvestTransactionsService.getAllTransactionsForUserBetweenDates(
          userId,
          0,
          DateTimeUtils.getCurrentUnixTimestamp(),
          prismaTx
        )) as TransactionFlowData[];
      const userAssets = InvestAssetService.calculateAssetsWithROI(
        assets,
        monthlySnapshots,
        allTransactions,
        true
      );

      const netByMonth = new Map<number, number>();
      for (const trx of allTransactions) {
        const index = getMonthIndexFromTimestamp(trx.date_timestamp);
        const flow = ROICalculator.calculateROI(0, [trx]);
        netByMonth.set(index, (netByMonth.get(index) ?? 0) + flow.totalNetFlows - flow.totalIncome);
      }
      const netInvestmentByMonth: Record<string, number> = {};
      const months = new Set([
        ...netByMonth.keys(),
        ...monthlySnapshots.map((s) => getMonthIndex(s.year, s.month)),
      ]);
      let cumulative = 0;
      for (const index of [...months].sort((a, b) => a - b)) {
        cumulative += netByMonth.get(index) ?? 0;
        const year = Math.floor((index - 1) / 12);
        netInvestmentByMonth[`${year}-${String(index - year * 12).padStart(2, '0')}`] = Number(
          cumulative.toFixed(2)
        );
      }

      // Calculate totals and distribution
      const { totalCurrentValue, totalCurrentlyInvestedValue, currentValueDistribution } =
        InvestAssetService.calculatePortfolioTotals(userAssets);

      // Determine first year of data
      const currentYear = DateTimeUtils.getYearFromTimestamp();
      const yearOfFirstSnapshot = monthlySnapshots[0]?.year ?? currentYear;
      const yearOfFirstTransaction = allTransactions.reduce(
        (earliestYear, transaction) =>
          Math.min(
            earliestYear,
            DateTimeUtils.getYearFromTimestamp(Number(transaction.date_timestamp))
          ),
        currentYear
      );
      const yearOfFirstActivity = Math.min(yearOfFirstSnapshot, yearOfFirstTransaction);

      // Calculate ROI by year (for historical chart data)
      const combinedRoiByYear = await InvestAssetService.getCombinedROIByYear(
        userId,
        yearOfFirstActivity,
        prismaTx,
        allTransactions,
        monthlySnapshots
      );

      // Extract current year metrics
      const currentYearROI = combinedRoiByYear[currentYear];

      // Calculate global ROI from yearly data
      const globalROI = InvestAssetService.calculateGlobalROI(combinedRoiByYear);
      const globalReturnMetrics = await InvestAssetService.calculateGlobalReturnMetrics(
        userId,
        monthlySnapshots,
        totalCurrentValue,
        prismaTx,
        allTransactions
      );
      const returnMetricsByYear = Object.fromEntries(
        Object.entries(combinedRoiByYear).map(([year, data]) => [year, data.return_metrics])
      );

      // Sort assets by absolute ROI value (descending) for top performers
      // Note: userAssets already have ROI calculated by getAllAssetsForUser
      const topPerformingAssets = [...userAssets].sort(
        (a, b) => (b.absolute_roi_value ?? 0) - (a.absolute_roi_value ?? 0)
      );
      const returnsByAssetClass = InvestAssetService.calculateReturnsByAssetClass(
        userAssets,
        monthlySnapshots,
        allTransactions,
        totalCurrentValue
      );

      return {
        // Global metrics
        global_roi_value: globalROI.value,
        global_roi_percentage: globalROI.percentage,
        total_current_value: totalCurrentValue,
        total_currently_invested_value: totalCurrentlyInvestedValue,

        // Current year metrics
        current_year_roi_value: currentYearROI?.roi_value ?? 0,
        current_year_roi_percentage: currentYearROI?.roi_percentage ?? 0,

        // Historical data
        net_investment_by_month: netInvestmentByMonth,
        monthly_snapshots: monthlySnapshots,
        current_value_distribution: currentValueDistribution,
        combined_roi_by_year: combinedRoiByYear,
        return_metrics: {
          by_year: returnMetricsByYear,
          current_year: currentYearROI?.return_metrics ?? createEmptyReturnMetrics(),
          global: globalReturnMetrics,
        },
        returns_by_asset_class: returnsByAssetClass,
        top_performing_assets: topPerformingAssets,
      };
    }, dbClient);
  }

  /**
   * Calculate portfolio totals and distribution from user assets
   */
  private static calculatePortfolioTotals(userAssets: Array<InvestAssetWithCalculatedAmounts>): {
    totalCurrentValue: number;
    totalCurrentlyInvestedValue: number;
    currentValueDistribution: Array<AssetTypeDistribution>;
  } {
    const valuesByType = new Map<string, number>();
    let totalCurrentValue = 0;
    let totalCurrentlyInvestedValue = 0;

    for (const asset of userAssets) {
      totalCurrentValue += asset.current_value ?? 0;
      totalCurrentlyInvestedValue += asset.currently_invested_value ?? 0;

      // Aggregate by asset type
      const currentTypeValue = valuesByType.get(asset.type) ?? 0;
      valuesByType.set(asset.type, currentTypeValue + (asset.current_value ?? 0));
    }

    // Build distribution array
    const currentValueDistribution: Array<AssetTypeDistribution> = [];
    for (const [type, value] of valuesByType) {
      currentValueDistribution.push({
        type,
        value,
        percentage: totalCurrentValue !== 0 ? (value / totalCurrentValue) * 100 : 0,
      });
    }

    return { totalCurrentValue, totalCurrentlyInvestedValue, currentValueDistribution };
  }

  private static calculateReturnsByAssetClass(
    userAssets: InvestAssetWithCalculatedAmounts[],
    monthlySnapshots: MonthlySnapshot[],
    allTransactions: TransactionFlowData[],
    totalPortfolioValue: number
  ): AssetClassReturnStats[] {
    const assetsByType = new Map<string, InvestAssetWithCalculatedAmounts[]>();

    for (const asset of userAssets) {
      if (!asset.type) continue;
      const assets = assetsByType.get(asset.type) ?? [];
      assets.push(asset);
      assetsByType.set(asset.type, assets);
    }

    return [...assetsByType.entries()]
      .map(([type, assets]) => {
        const assetIds = new Set(assets.map((asset) => asset.asset_id?.toString()));
        const classSnapshots = monthlySnapshots.filter((snapshot) =>
          assetIds.has(snapshot.asset_id.toString())
        );
        const classTransactions = allTransactions.filter((transaction) =>
          assetIds.has(
            (transaction as TransactionFlowData & { asset_id?: bigint }).asset_id?.toString()
          )
        );
        const currentValue = assets.reduce((total, asset) => total + (asset.current_value ?? 0), 0);
        const metrics = InvestAssetService.calculateScopeReturnMetrics(
          classTransactions,
          classSnapshots,
          currentValue,
          false
        );

        return {
          type,
          asset_count: assets.length,
          cost_basis: assets.some((a) => a.cost_basis == null)
            ? null
            : Number(assets.reduce((sum, a) => sum + (a.cost_basis ?? 0), 0).toFixed(2)),
          invested_value: assets.reduce((total, asset) => total + (asset.invested_value ?? 0), 0),
          fees_taxes: assets.reduce((total, asset) => total + (asset.fees_taxes ?? 0), 0),
          current_value: currentValue,
          allocation_percentage:
            totalPortfolioValue !== 0 ? (currentValue / totalPortfolioValue) * 100 : 0,
          return_metrics: {
            current_year: metrics.current_year,
            global: metrics.global,
          },
        };
      })
      .sort((left, right) => right.current_value - left.current_value);
  }

  /**
   * Calculate global (all-time) ROI from yearly ROI data
   *
   * Simple ROI = Total Gain / Total Money Invested (initial investment)
   */
  private static calculateGlobalROI(roiByYear: Record<number, YearlyROI>): {
    value: number;
    percentage: number | string;
  } {
    const years = Object.keys(roiByYear)
      .map(Number)
      .sort((a, b) => a - b);

    if (years.length === 0) {
      return { value: 0, percentage: 0 };
    }

    let totalNetFlows = 0;
    let totalMoneyOut = 0;
    let firstYearBeginningValue = 0;

    for (let i = 0; i < years.length; i++) {
      const yearData = roiByYear[years[i]];
      totalNetFlows += yearData.total_net_flows;
      totalMoneyOut += yearData.total_inflow; // total_inflow stores totalMoneyOut

      if (i === 0) {
        firstYearBeginningValue = yearData.beginning_value;
      }
    }

    const lastYear = years[years.length - 1];
    const endingValue = roiByYear[lastYear].ending_value;

    // Global ROI value = ending value - beginning value - net flows
    const globalRoiValue = endingValue - firstYearBeginningValue - totalNetFlows;

    // Cost basis = beginning value + total money invested (not net flows)
    const costBasis = firstYearBeginningValue + totalMoneyOut;
    const globalRoiPercentage = costBasis > 0 ? (globalRoiValue / costBasis) * 100 : 0;

    return {
      value: globalRoiValue,
      percentage: costBasis <= 0 ? '-' : globalRoiPercentage,
    };
  }

  private static async calculateGlobalReturnMetrics(
    userId: bigint,
    monthlySnapshots: Array<MonthlySnapshot>,
    totalCurrentValue: number,
    dbClient = prisma,
    prefetchedTransactions?: TransactionFlowData[]
  ): Promise<PeriodReturnMetrics> {
    if (monthlySnapshots.length === 0) return createEmptyReturnMetrics();

    const firstSnapshot = monthlySnapshots[0];
    const periodStartFromSnapshots = DateTimeUtils.getUnixTimestampFromDate(
      new Date(firstSnapshot.year, firstSnapshot.month - 1, 1)
    );
    const periodEndTimestamp = DateTimeUtils.getCurrentUnixTimestamp();
    const allTransactions =
      prefetchedTransactions ??
      ((await InvestTransactionsService.getAllTransactionsForUserBetweenDates(
        userId,
        periodStartFromSnapshots,
        periodEndTimestamp,
        dbClient
      )) as TransactionFlowData[]);
    const firstTransactionTimestamp = allTransactions.reduce(
      (earliestTimestamp, transaction) =>
        Math.min(earliestTimestamp, Number(transaction.date_timestamp)),
      periodStartFromSnapshots
    );
    const periodStartTimestamp =
      allTransactions.length > 0 ? firstTransactionTimestamp : periodStartFromSnapshots;
    const portfolioValueByMonth = buildPortfolioValueByMonth(monthlySnapshots);

    return InvestAssetService.withInvalidPortfolioReturn(
      calculatePeriodReturnMetrics({
        beginningValue: 0,
        endingValue: totalCurrentValue,
        transactions: allTransactions.filter(
          (transaction) => Number(transaction.date_timestamp) >= periodStartTimestamp
        ),
        periodStartTimestamp,
        periodEndTimestamp,
        portfolioValueByMonth,
        holdingTransactions: allTransactions,
      }),
      InvestAssetService.getSnapshotDataIssues(monthlySnapshots)
    );
  }

  /**
   * Calculate simple ROI for a single asset
   * ROI = Net Return / Total Money Invested (initial investment)
   *
   * @param assetTransactions All transactions for this asset
   * @param currentValue Current value of the asset
   * @returns ROI value and percentage
   */
  private static calculateSingleAssetROI(
    assetTransactions: TransactionFlowData[],
    currentValue: number
  ): { value: number; percentage: number | string } {
    if (assetTransactions.length === 0) {
      return { value: 0, percentage: 0 };
    }

    // Calculate ROI using the centralized calculator
    const { roiValue, totalMoneyOut } = ROICalculator.calculateROI(currentValue, assetTransactions);
    const hasCapitalContribution = assetTransactions.some(
      (transaction) => transaction.trx_type === 'B' && Number(transaction.total_price) > 0
    );

    return {
      value: roiValue,
      percentage:
        hasCapitalContribution && totalMoneyOut > 0 ? (roiValue / totalMoneyOut) * 100 : '-',
    };
  }

  static async getAllAssetsSummaryForUser(userId: bigint, dbClient = prisma) {
    return performDatabaseRequest(async (prismaTx) => {
      return prismaTx.invest_assets.findMany({
        where: {
          users_user_id: userId,
        },
        select: {
          asset_id: true,
          name: true,
          ticker: true,
          type: true,
          valuation_mode: true,
          price_symbol: true,
        },
      });
    }, dbClient);
  }

  static async deleteAsset(userId: bigint, assetId: bigint, dbClient = undefined) {
    return performDatabaseRequest(async (prismaTx) => {
      if (!(await InvestAssetService.doesAssetBelongToUser(userId, assetId, prismaTx))) {
        throw APIError.notAuthorized();
      }

      // delete transactions
      await prismaTx.invest_transactions.deleteMany({
        where: {
          invest_assets_asset_id: assetId,
        },
      });

      // delete snapshot references
      await prismaTx.invest_asset_evo_snapshot.deleteMany({
        where: {
          invest_assets_asset_id: assetId,
        },
      });

      // delete asset
      await prismaTx.invest_assets.delete({
        where: { asset_id: assetId },
      });
    }, dbClient);
  }

  static async addCustomBalanceSnapshot(
    assetId: bigint,
    month: number,
    year: number,
    units: number,
    investedAmount: number,
    currentAmount: number,
    withdrawnAmount: number,
    incomeAmount: number,
    costAmount: number,
    feesTaxes: number,
    valuationSource: ValuationSource,
    dbClient = prisma
  ) {
    const currentTimestamp = DateTimeUtils.getCurrentUnixTimestamp();
    return dbClient.$queryRaw`INSERT INTO invest_asset_evo_snapshot (month, year, units, invested_amount, current_value, invest_assets_asset_id, created_at, updated_at, withdrawn_amount, income_amount, cost_amount, fees_taxes, valuation_source)
                                    VALUES (${month}, ${year}, ${units}, ${investedAmount}, ${currentAmount}, ${assetId}, ${currentTimestamp}, ${currentTimestamp}, ${withdrawnAmount}, ${incomeAmount}, ${costAmount}, ${feesTaxes}, ${valuationSource})
                                    ON DUPLICATE KEY UPDATE units = ${units}, invested_amount = ${investedAmount}, updated_at = ${currentTimestamp}, withdrawn_amount = ${withdrawnAmount}, income_amount = ${incomeAmount}, cost_amount = ${costAmount}, fees_taxes = ${feesTaxes};`;
  }

  static async getAllTransactionsForAssetBetweenDates(
    assetId: bigint,
    fromDate: bigint | number,
    toDate: bigint | number,
    dbClient = prisma
  ): Promise<Array<Prisma.Invest_transactionsMaxAggregateOutputType>> {
    return performDatabaseRequest(async (prismaTx) => {
      return prismaTx.$queryRaw`SELECT * FROM invest_transactions 
              WHERE date_timestamp BETWEEN ${fromDate} AND ${toDate}
              AND invest_assets_asset_id = ${assetId}
              ORDER BY date_timestamp ASC`;
    }, dbClient);
  }

  static async recalculateSnapshotForAssetsIncrementally(
    assetId: bigint,
    originalFromDate: number | bigint,
    originalToDate: number | bigint,
    dbClient = undefined
  ) {
    return performDatabaseRequest(async (prismaTx) => {
      /* Logger.addLog(`account: ${accountId} | fromDate: ${fromDate} | toDate: ${toDate}`); */
      /*
       * Given that I'm unable to know the invested/current amounts of an asset at any specific time (only at the end of each month),
       * I will need to recalculate from the beginning of the month relative to $fromDate all the way to the end of
       * month associated with $toDate.
       */

      let beginMonth = DateTimeUtils.getMonthNumberFromTimestamp(originalFromDate);
      let beginYear = DateTimeUtils.getYearFromTimestamp(originalFromDate);
      Logger.addLog(`Begin month: ${beginMonth} | original from date: ${originalFromDate}`);
      // Get snapshot from 2 months prior of begin date
      let priorMonthsSnapshot = await InvestAssetService.getLatestSnapshotForAsset(
        assetId,
        beginMonth > 2 ? beginMonth - 2 : 12 - 2 + beginMonth,
        beginMonth > 2 ? beginYear : beginYear - 1,
        prismaTx
      );

      if (!priorMonthsSnapshot) {
        priorMonthsSnapshot = {
          units: Decimal(0),
          current_value: 0,
          invested_amount: 0,
          year: -1,
          month: -1,
          invest_assets_asset_id: assetId,
          withdrawn_amount: 0,
          income_amount: 0,
          cost_amount: 0,
          fees_taxes: 0,
          updated_at: -1,
          created_at: -1,
        };
      }

      await InvestAssetService.addCustomBalanceSnapshot(
        assetId,
        beginMonth,
        beginYear,
        Number(priorMonthsSnapshot.units),
        Number(priorMonthsSnapshot.invested_amount),
        Number(priorMonthsSnapshot.current_value),
        Number(priorMonthsSnapshot.withdrawn_amount),
        Number(priorMonthsSnapshot.income_amount ?? 0),
        Number(priorMonthsSnapshot.cost_amount ?? 0),
        Number(priorMonthsSnapshot.fees_taxes ?? 0),
        'generated',
        prismaTx
      );

      // Reset snapshots for next 2 months (in case there are no transactions in these months and the balance doesn't get recalculated
      let addCustomBalanceSnapshotsPromises = [];
      addCustomBalanceSnapshotsPromises.push(
        InvestAssetService.addCustomBalanceSnapshot(
          assetId,
          DateTimeUtils.incrementMonthByX(beginMonth, beginYear, 1).month,
          DateTimeUtils.incrementMonthByX(beginMonth, beginYear, 1).year,
          Number(priorMonthsSnapshot.units),
          Number(priorMonthsSnapshot.invested_amount),
          Number(priorMonthsSnapshot.current_value),
          Number(priorMonthsSnapshot.withdrawn_amount),
          Number(priorMonthsSnapshot.income_amount ?? 0),
          Number(priorMonthsSnapshot.cost_amount ?? 0),
          Number(priorMonthsSnapshot.fees_taxes ?? 0),
          'generated',
          prismaTx
        )
      );

      addCustomBalanceSnapshotsPromises.push(
        InvestAssetService.addCustomBalanceSnapshot(
          assetId,
          DateTimeUtils.incrementMonthByX(beginMonth, beginYear, 2).month,
          DateTimeUtils.incrementMonthByX(beginMonth, beginYear, 2).year,
          Number(priorMonthsSnapshot.units),
          Number(priorMonthsSnapshot.invested_amount),
          Number(priorMonthsSnapshot.current_value),
          Number(priorMonthsSnapshot.withdrawn_amount),
          Number(priorMonthsSnapshot.income_amount ?? 0),
          Number(priorMonthsSnapshot.cost_amount ?? 0),
          Number(priorMonthsSnapshot.fees_taxes ?? 0),
          'generated',
          prismaTx
        )
      );

      await Promise.all(addCustomBalanceSnapshotsPromises);

      const recalcStartMonth = beginMonth;
      const recalcStartYear = beginYear;

      if (beginMonth > 1) beginMonth--;
      else {
        beginMonth = 12;
        beginYear--;
      }

      let endMonth = DateTimeUtils.getMonthNumberFromTimestamp(originalToDate);
      let endYear = DateTimeUtils.getYearFromTimestamp(originalToDate);

      if (endMonth < 12) endMonth++;
      else {
        endMonth = 1;
        endYear++;
      }

      const fromDate = DateTimeUtils.getUnixTimestampFromDate(
        new Date(beginYear, beginMonth - 1, 1)
      );
      const toDate = DateTimeUtils.getUnixTimestampFromDate(new Date(endYear, endMonth - 1, 1));

      const trxList = await InvestAssetService.getAllTransactionsForAssetBetweenDates(
        assetId,
        fromDate,
        toDate,
        prismaTx
      );
      /*Logger.addLog(`----- dates between ${fromDate} & ${toDate}`);
      Logger.addStringifiedLog(trxList);
      Logger.addLog('-----');*/
      let initialSnapshot = priorMonthsSnapshot;
      if (!initialSnapshot) {
        initialSnapshot = {
          units: Decimal(0),
          current_value: 0,
          invested_amount: 0,
          year: -1,
          month: -1,
          invest_assets_asset_id: assetId,
          withdrawn_amount: 0,
          income_amount: 0,
          cost_amount: 0,
          updated_at: -1,
          created_at: -1,
        };
      }

      const startingState = { ...initialSnapshot };

      for (const trx of trxList) {
        const trxDate = Number(trx.date_timestamp);
        const month = DateTimeUtils.getMonthNumberFromTimestamp(trxDate);
        const year = DateTimeUtils.getYearFromTimestamp(trxDate);

        InvestAssetService.applyTransactionToSnapshot(initialSnapshot, trx);

        /* Automatically add snapshots for current & next 6 months in order to create a buffer*/
        addCustomBalanceSnapshotsPromises = [];

        addCustomBalanceSnapshotsPromises.push(
          InvestAssetService.addCustomBalanceSnapshot(
            assetId,
            month,
            year,
            Number(initialSnapshot.units),
            Number(initialSnapshot.invested_amount),
            Number(initialSnapshot.current_value),
            Number(initialSnapshot.withdrawn_amount),
            Number(initialSnapshot.income_amount ?? 0),
            Number(initialSnapshot.cost_amount ?? 0),
            Number(initialSnapshot.fees_taxes ?? 0),
            'generated',
            prismaTx
          )
        );

        for (let i = 1; i <= 6; i++) {
          addCustomBalanceSnapshotsPromises.push(
            InvestAssetService.addCustomBalanceSnapshot(
              assetId,
              DateTimeUtils.incrementMonthByX(month, year, i).month,
              DateTimeUtils.incrementMonthByX(month, year, i).year,
              Number(initialSnapshot.units),
              Number(initialSnapshot.invested_amount),
              Number(initialSnapshot.current_value),
              Number(initialSnapshot.withdrawn_amount),
              Number(initialSnapshot.income_amount ?? 0),
              Number(initialSnapshot.cost_amount ?? 0),
              Number(initialSnapshot.fees_taxes ?? 0),
              'generated',
              prismaTx
            )
          );
        }

        await Promise.all(addCustomBalanceSnapshotsPromises);
      }

      // The buffers above only cover 6 months after each trx, so snapshots left over from a trx
      // that was deleted or moved could keep stale amounts. Bring every later snapshot in line.
      await InvestAssetService.rewriteSnapshotsAfterMonth(
        assetId,
        recalcStartMonth,
        recalcStartYear,
        startingState,
        fromDate,
        prismaTx
      );

      return initialSnapshot;
    }, dbClient);
  }

  private static applyTransactionToSnapshot(
    snapshot: InvestAssetEvoSnapshot,
    trx: Prisma.Invest_transactionsMaxAggregateOutputType
  ) {
    const trxType = trx.type;
    const changeInAmounts = trx.total_price;
    const changeInUnits = trx.units;
    if (trx.fees_taxes_amount > 0 && trx.fees_taxes_units <= Decimal(0)) {
      snapshot.fees_taxes = BigInt(snapshot.fees_taxes) + BigInt(trx.fees_taxes_amount);
    } else if (trx.fees_taxes_units > Decimal(0)) {
      snapshot.units = Decimal(snapshot.units).minus(trx.fees_taxes_units);
    }
    switch (trxType) {
      case MYFIN.INVEST.TRX_TYPE.BUY:
        // BUY: +units, +invested_amount, +fees_taxes
        snapshot.invested_amount = BigInt(snapshot.invested_amount) + BigInt(changeInAmounts);
        snapshot.units = Decimal(snapshot.units).add(changeInUnits);
        break;

      case MYFIN.INVEST.TRX_TYPE.SELL:
        // SELL: -units, +withdrawn_amount, +fees_taxes
        snapshot.withdrawn_amount = BigInt(snapshot.withdrawn_amount) + BigInt(changeInAmounts);
        snapshot.units = Decimal(snapshot.units).minus(changeInUnits);
        break;

      case MYFIN.INVEST.TRX_TYPE.INCOME:
        // INCOME: +units (if > 0), +income_amount (if total_price > 0)
        if (changeInUnits > Decimal(0)) {
          snapshot.units = Decimal(snapshot.units).add(changeInUnits);
        }
        if (BigInt(changeInAmounts) > 0) {
          snapshot.income_amount = BigInt(snapshot.income_amount ?? 0) + BigInt(changeInAmounts);
        }
        break;

      case MYFIN.INVEST.TRX_TYPE.COST:
        // COST: -units (if > 0), +cost_amount (if total_price > 0)
        if (changeInUnits > Decimal(0)) {
          snapshot.units = Decimal(snapshot.units).minus(changeInUnits);
        } else if (BigInt(changeInAmounts) > 0) {
          snapshot.cost_amount = BigInt(snapshot.cost_amount ?? 0) + BigInt(changeInAmounts);
        }
        break;
    }
  }

  /**
   * Sets the units and amounts of every existing snapshot after the given month to the cumulative
   * state at that month, starting from startingState and applying the asset's transactions since fromDate.
   * Valuations (current_value and valuation_source) are left untouched.
   * Returns how many snapshots were changed.
   */
  private static async rewriteSnapshotsAfterMonth(
    assetId: bigint,
    month: number,
    year: number,
    startingState: InvestAssetEvoSnapshot,
    fromDate: bigint | number,
    dbClient = prisma
  ) {
    const laterSnapshots =
      (await dbClient.$queryRaw`SELECT month, year, units, invested_amount, withdrawn_amount,
                                                            income_amount, cost_amount, fees_taxes
                                                     FROM invest_asset_evo_snapshot
                                                     WHERE invest_assets_asset_id = ${assetId}
                                                       AND (year > ${year} OR (year = ${year} AND month > ${month}))
                                                     ORDER BY year ASC, month ASC`) as Array<InvestAssetEvoSnapshot>;
    if (laterSnapshots.length < 1) return 0;

    const lastSnapshot = laterSnapshots[laterSnapshots.length - 1];
    const endOfLastSnapshotMonth =
      DateTimeUtils.getUnixTimestampFromDate(new Date(lastSnapshot.year, lastSnapshot.month, 1)) -
      1;
    const trxList = await InvestAssetService.getAllTransactionsForAssetBetweenDates(
      assetId,
      fromDate,
      endOfLastSnapshotMonth,
      dbClient
    );

    const state: InvestAssetEvoSnapshot = { ...startingState };
    let trxIndex = 0;
    let updatedCount = 0;
    for (const snapshot of laterSnapshots) {
      const snapshotMonthIndex = getMonthIndex(snapshot.year, snapshot.month);
      while (
        trxIndex < trxList.length &&
        getMonthIndexFromTimestamp(trxList[trxIndex].date_timestamp) <= snapshotMonthIndex
      ) {
        InvestAssetService.applyTransactionToSnapshot(state, trxList[trxIndex]);
        trxIndex++;
      }

      const isUpToDate =
        new Decimal(snapshot.units ?? 0).equals(new Decimal(state.units ?? 0)) &&
        Number(snapshot.invested_amount ?? 0) === Number(state.invested_amount ?? 0) &&
        Number(snapshot.withdrawn_amount ?? 0) === Number(state.withdrawn_amount ?? 0) &&
        Number(snapshot.income_amount ?? 0) === Number(state.income_amount ?? 0) &&
        Number(snapshot.cost_amount ?? 0) === Number(state.cost_amount ?? 0) &&
        Number(snapshot.fees_taxes ?? 0) === Number(state.fees_taxes ?? 0);
      if (isUpToDate) continue;

      await dbClient.$queryRaw`UPDATE invest_asset_evo_snapshot
                               SET units            = ${Number(state.units ?? 0)},
                                   invested_amount  = ${Number(state.invested_amount ?? 0)},
                                   withdrawn_amount = ${Number(state.withdrawn_amount ?? 0)},
                                   income_amount    = ${Number(state.income_amount ?? 0)},
                                   cost_amount      = ${Number(state.cost_amount ?? 0)},
                                   fees_taxes       = ${Number(state.fees_taxes ?? 0)},
                                   updated_at       = ${DateTimeUtils.getCurrentUnixTimestamp()}
                               WHERE invest_assets_asset_id = ${assetId}
                                 AND year = ${snapshot.year}
                                 AND month = ${snapshot.month}`;
      updatedCount++;
    }
    return updatedCount;
  }

  /**
   * Rebuilds the units and amounts of every snapshot of the user's assets from their transactions.
   * Valuations (current_value, valuation_source and observed_units) are never changed and no snapshot
   * is added or removed, so running it again changes nothing.
   * Returns what was changed and the valuations that still need checking.
   */
  static async recalculateAllAssetsForUser(
    userId: bigint,
    dbClient = undefined
  ): Promise<AssetRecalculationResult> {
    return performDatabaseRequest(
      async (prismaTx) => {
        const assets = await prismaTx.invest_assets.findMany({
          where: { users_user_id: userId },
          select: { asset_id: true },
        });

        let updatedSnapshots = 0;
        for (const { asset_id: assetId } of assets) {
          updatedSnapshots += await InvestAssetService.rewriteSnapshotsAfterMonth(
            assetId,
            0,
            0,
            {
              month: 0,
              year: 0,
              units: new Decimal(0),
              invested_amount: 0,
              current_value: 0,
              invest_assets_asset_id: assetId,
              created_at: 0,
              updated_at: 0,
              withdrawn_amount: 0,
              income_amount: 0,
              cost_amount: 0,
              fees_taxes: 0,
            },
            0,
            prismaTx
          );
          const latestSnapshot = await InvestAssetService.getLatestSnapshotForAsset(
            assetId,
            undefined,
            undefined,
            prismaTx
          );
          if (latestSnapshot) {
            await prismaTx.invest_assets.update({
              where: { asset_id: assetId },
              data: { units: latestSnapshot.units },
            });
          }
        }

        return {
          assets_recalculated: assets.length,
          snapshots_updated: updatedSnapshots,
          issues: await InvestAssetService.getValuationIssuesForUser(userId, prismaTx),
        };
      },
      dbClient,
      { timeout: 120_000 }
    );
  }

  /** Valuation problems left after a recalculation, with consecutive months merged into one range. */
  private static async getValuationIssuesForUser(
    userId: bigint,
    dbClient = prisma
  ): Promise<AssetValuationIssue[]> {
    const issues: AssetValuationIssue[] = [];
    const openRanges = new Map<string, AssetValuationIssue>();
    const snapshots = await InvestAssetService.getAllAssetSnapshotsForUser(userId, dbClient);
    for (const snapshot of snapshots) {
      for (const code of snapshot.validation_reasons) {
        const key = `${snapshot.asset_id}-${code}`;
        const range = openRanges.get(key);
        if (
          range &&
          getMonthIndex(range.to_year, range.to_month) + 1 ===
            getMonthIndex(snapshot.year, snapshot.month)
        ) {
          range.to_month = snapshot.month;
          range.to_year = snapshot.year;
          continue;
        }
        const issue: AssetValuationIssue = {
          asset_id: snapshot.asset_id,
          asset_name: snapshot.asset_name,
          code,
          month: snapshot.month,
          year: snapshot.year,
          to_month: snapshot.month,
          to_year: snapshot.year,
        };
        openRanges.set(key, issue);
        issues.push(issue);
      }
    }

    const assets = await InvestAssetService.getAllAssetsForUser(userId, dbClient);
    for (const asset of assets) {
      if (!asset.valuation_warning) continue;
      issues.push({
        asset_id: asset.asset_id,
        asset_name: asset.name,
        code: asset.valuation_warning,
      });
    }
    return issues;
  }

  static async deleteAllAssetEvoSnapshotsForUser(userId: bigint, dbClient = prisma) {
    return dbClient.$queryRaw`DELETE invest_asset_evo_snapshot FROM invest_asset_evo_snapshot 
      LEFT JOIN invest_assets ON invest_assets.asset_id = invest_asset_evo_snapshot.invest_assets_asset_id 
      WHERE users_user_id = ${userId} `;
  }
}

export default InvestAssetService;
