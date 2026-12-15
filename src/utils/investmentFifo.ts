import { MYFIN } from '../consts.js';
import type { TransactionFlowData } from './ROICalculator.js';

// Half a storage increment so the smallest representable holding remains valid.
export const UNIT_EPSILON = 0.0000005;
const toNumber = (value: bigint | number | string | null | undefined) => Number(value ?? 0);
// Same-day transactions are processed in this order, so a sell entered before its same-day buy still matches it.
const TRX_TYPE_ORDER: Record<string, number> = {
  [MYFIN.INVEST.TRX_TYPE.BUY]: 0,
  [MYFIN.INVEST.TRX_TYPE.INCOME]: 1,
  [MYFIN.INVEST.TRX_TYPE.SELL]: 2,
  [MYFIN.INVEST.TRX_TYPE.COST]: 3,
};

export type AnnualReportTransaction = {
  asset_broker?: string | null;
  asset_id: bigint | number;
  asset_name: string;
  asset_ticker?: string | null;
  asset_type: string;
  date_timestamp: bigint | number;
  fees_taxes_amount?: bigint | number | null;
  fees_taxes_units?: bigint | number | null;
  note?: string | null;
  total_price: bigint | number;
  transaction_id: bigint | number;
  trx_type: string;
  units: bigint | number;
};

/**
 * A FIFO lot. `units` and `cost`/`fees` are fixed when the lot is created, so the cost per unit never
 * changes. `remaining_units` goes down as sells match the lot or units leave without a sale.
 */
export type FifoLot = {
  cost: number;
  fees: number;
  remaining_units: number;
  transaction: AnnualReportTransaction;
  units: number;
};

export const getTransactionId = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.transaction_id);

export const getAssetId = (transaction: AnnualReportTransaction) => toNumber(transaction.asset_id);

export const getTimestamp = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.date_timestamp);

export const getTotalPrice = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.total_price);

export const getUnits = (transaction: AnnualReportTransaction) => toNumber(transaction.units);

export const getFeesAmount = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.fees_taxes_amount);

export const getFeesUnits = (transaction: AnnualReportTransaction) =>
  toNumber(transaction.fees_taxes_units);

export const hasFeesInUnits = (transaction: AnnualReportTransaction) =>
  getFeesUnits(transaction) > UNIT_EPSILON;

// When fees are deducted in units, fees_taxes_amount is only the value of those units, not extra cash paid.
export const getExternalFees = (transaction: AnnualReportTransaction) =>
  hasFeesInUnits(transaction) ? 0 : getFeesAmount(transaction);

type OrderedTransaction = Pick<
  TransactionFlowData,
  'date_timestamp' | 'trx_type' | 'transaction_id'
>;

export const compareTransactionsByTime = (a: OrderedTransaction, b: OrderedTransaction) => {
  const timestampDiff = toNumber(a.date_timestamp) - toNumber(b.date_timestamp);
  if (timestampDiff !== 0) return timestampDiff;

  const typeDiff = (TRX_TYPE_ORDER[a.trx_type] ?? 99) - (TRX_TYPE_ORDER[b.trx_type] ?? 99);
  if (typeDiff !== 0) return typeDiff;

  return toNumber(a.transaction_id) - toNumber(b.transaction_id);
};

export const compareTransactions = (a: AnnualReportTransaction, b: AnnualReportTransaction) => {
  const assetDiff = getAssetId(a) - getAssetId(b);
  if (assetDiff !== 0) return assetDiff;

  return compareTransactionsByTime(a, b);
};

/** Buys and income add units, sells and costs remove them, and fee units always leave the holding. */
export const getUnitChange = (
  transaction: Pick<TransactionFlowData, 'trx_type' | 'units' | 'fees_taxes_units'>
) => {
  const removesUnits =
    transaction.trx_type === MYFIN.INVEST.TRX_TYPE.SELL ||
    transaction.trx_type === MYFIN.INVEST.TRX_TYPE.COST;
  const units = toNumber(transaction.units);
  return (removesUnits ? -units : units) - toNumber(transaction.fees_taxes_units);
};

/**
 * Builds the lot a transaction adds, mirroring how holdings are calculated: units net of any fee units.
 * BUY lots cost the full purchase amount (fees paid in units end up in the cost per unit).
 * INCOME lots (units received for free) have zero acquisition cost.
 */
export const createLot = (transaction: AnnualReportTransaction): FifoLot | undefined => {
  const isBuy = transaction.trx_type === MYFIN.INVEST.TRX_TYPE.BUY;
  const isIncome = transaction.trx_type === MYFIN.INVEST.TRX_TYPE.INCOME;
  if (!isBuy && !isIncome) return undefined;

  const units = getUnits(transaction) - getFeesUnits(transaction);
  if (units <= UNIT_EPSILON) return undefined;

  return {
    cost: isBuy ? getTotalPrice(transaction) : 0,
    fees: isBuy ? getExternalFees(transaction) : 0,
    remaining_units: units,
    transaction,
    units,
  };
};

/** Units that leave the holding without being sold: COST units and fee units deducted on a SELL. */
export const getUnitsRemovedWithoutSale = (transaction: AnnualReportTransaction) => {
  if (transaction.trx_type === MYFIN.INVEST.TRX_TYPE.COST) return getUnits(transaction);
  if (transaction.trx_type === MYFIN.INVEST.TRX_TYPE.SELL) return getFeesUnits(transaction);
  return 0;
};

/** Takes units from the oldest lots without realizing a gain or loss. Their cost leaves with them. */
export const removeUnitsFromLots = (
  lots: FifoLot[],
  units: number,
  onMatch?: (lot: FifoLot, units: number) => void
) => {
  let remaining = units;
  while (remaining > UNIT_EPSILON && lots.length > 0) {
    const lot = lots[0];
    const removed = Math.min(remaining, lot.remaining_units);
    onMatch?.(lot, removed);
    lot.remaining_units -= removed;
    remaining -= removed;
    if (lot.remaining_units <= UNIT_EPSILON) lots.shift();
  }
  return remaining;
};

export function matchSale(
  lots: FifoLot[],
  transaction: AnnualReportTransaction,
  onMatch: (
    lot: FifoLot,
    match: {
      matchedUnits: number;
      acquisitionCost: number;
      acquisitionFees: number;
      proceeds: number;
      sellFees: number;
      gainLoss: number;
    }
  ) => void
) {
  const sellUnits = getUnits(transaction);
  return removeUnitsFromLots(lots, sellUnits, (lot, matchedUnits) => {
    const lotRatio = matchedUnits / lot.units;
    const sellRatio = matchedUnits / sellUnits;
    const acquisitionCost = lot.cost * lotRatio;
    const acquisitionFees = lot.fees * lotRatio;
    const proceeds = getTotalPrice(transaction) * sellRatio;
    const sellFees = getExternalFees(transaction) * sellRatio;
    const gainLoss = proceeds - sellFees - acquisitionCost - acquisitionFees;

    onMatch(lot, { matchedUnits, acquisitionCost, acquisitionFees, proceeds, sellFees, gainLoss });
  });
}

// Asset services use cents. Report transactions and lots use currency units.
export function calculateHoldings(flows: TransactionFlowData[], value: number) {
  const transactions: AnnualReportTransaction[] = flows.map((t) => ({
    ...t,
    asset_id: t.asset_id ?? 0,
    asset_type: '',
    asset_name: '',
    transaction_id: t.transaction_id ?? 0,
    units: t.units ?? 0,
    total_price: Number(t.total_price) / 100,
    fees_taxes_amount: Number(t.fees_taxes_amount ?? 0) / 100,
  }));
  const lots: FifoLot[] = [];
  let realized = 0;
  let incomplete = false;
  for (const trx of transactions.sort(compareTransactions)) {
    const lot = createLot(trx);
    if (lot) lots.push(lot);
    if (trx.trx_type === 'S') {
      const unmatched = matchSale(lots, trx, (_, m) => {
        realized += m.gainLoss;
      });
      if (unmatched > UNIT_EPSILON) incomplete = true;
    }
    if (removeUnitsFromLots(lots, getUnitsRemovedWithoutSale(trx)) > UNIT_EPSILON)
      incomplete = true;
  }
  const units = lots.reduce((total, lot) => total + lot.remaining_units, 0);
  const cost = lots.reduce(
    (total, lot) => total + ((lot.cost + lot.fees) * lot.remaining_units) / lot.units,
    0
  );
  return {
    cost_basis: incomplete ? null : Number(cost.toFixed(2)),
    avg_cost_per_unit: incomplete || !units ? null : cost / units,
    realized_gain: incomplete ? null : Number(realized.toFixed(2)),
    unrealized_gain: incomplete || (!units && value > 0) ? null : Number((value - cost).toFixed(2)),
  };
}
