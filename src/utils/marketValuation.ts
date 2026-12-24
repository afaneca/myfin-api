import DateTimeUtils from './DateTimeUtils.js';
import type { TransactionFlowData } from './ROICalculator.js';
import {
  type CashValuationResult,
  type ExistingValuation,
  type ValuationSource,
  isTypedValuationSource,
} from './cashValuation.js';
import { UNIT_EPSILON, compareTransactionsByTime, getUnitChange } from './investmentFifo.js';

export type MarketValuationResult = CashValuationResult | 'missing';

export interface StoredClose {
  /** YYYY-MM-DD in the exchange's time zone. */
  date: string;
  close: number;
}

export interface MarketValuationMonth {
  month: number;
  year: number;
  /** In currency units, null when the month has no value yet. */
  current_value: number | null;
  current_source: ValuationSource | null;
  units: number;
  /** The close behind the value, null when there is no price for the month. */
  price: number | null;
  /** units × price in the main currency, null when it can't be worked out. */
  computed_value: number | null;
  result: MarketValuationResult;
}

interface MarketValuationInput {
  /** Every transaction of the asset. */
  transactions: TransactionFlowData[];
  existing: ExistingValuation[];
  /** Stored closes of the asset's symbol, sorted by date. */
  closes: StoredClose[];
  priceCurrency: string;
  mainCurrency: string;
  fromMonth: number;
  fromYear: number;
  toMonth: number;
  toYear: number;
  replaceTyped?: boolean;
}

/** A month's close may be this many days before the month starts (long market closures). */
const MAX_DAYS_BEFORE_MONTH = 10;

const monthIndex = (year: number, month: number) => year * 12 + month;
const timestampMonthIndex = (timestamp: bigint | number) =>
  monthIndex(
    DateTimeUtils.getYearFromTimestamp(Number(timestamp)),
    DateTimeUtils.getMonthNumberFromTimestamp(Number(timestamp))
  );
const pad = (value: number) => String(value).padStart(2, '0');

/** The last day of a month as YYYY-MM-DD. */
export const monthEndDate = (year: number, month: number) =>
  `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;

const daysBefore = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

/**
 * The close a month is valued at: the last close on or before the month's last day, in the
 * exchange's time zone. For the current month that is the latest close. Null when the symbol has
 * no close close enough to the month (before it was listed, or a gap in the stored prices).
 */
export const getMonthClose = (closes: StoredClose[], year: number, month: number) => {
  const end = monthEndDate(year, month);
  const earliest = daysBefore(`${year}-${pad(month)}-01`, MAX_DAYS_BEFORE_MONTH);
  let low = 0;
  let high = closes.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (closes[mid].date <= end) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (found < 0 || closes[found].date < earliest) return null;
  return closes[found].close;
};

/**
 * The value of some units at a price, in cents of the user's main currency. This is the only place
 * a price becomes a value, so converting other currencies can be added here later. Today a price in
 * another currency has no value (null).
 */
export const priceToValueCents = (
  units: number,
  price: number,
  priceCurrency: string,
  mainCurrency: string
): number | null => {
  if (priceCurrency.toUpperCase() !== mainCurrency.toUpperCase()) return null;
  if (Math.abs(units) < UNIT_EPSILON) return 0;
  return Math.round(units * price * 100);
};

/**
 * Works out each month's value of a market-priced asset: units held at the end of the month × the
 * month's close. A month the user typed is kept unless replaceTyped is set. Each month stands on its
 * own, so a typed month doesn't change the months after it.
 */
export const calculateMarketValuation = ({
  transactions,
  existing,
  closes,
  priceCurrency,
  mainCurrency,
  fromMonth,
  fromYear,
  toMonth,
  toYear,
  replaceTyped = false,
}: MarketValuationInput): MarketValuationMonth[] => {
  const sorted = [...transactions].sort(compareTransactionsByTime);
  const existingByMonth = new Map(existing.map((row) => [monthIndex(row.year, row.month), row]));
  const fromIndex = monthIndex(fromYear, fromMonth);
  const toIndex = monthIndex(toYear, toMonth);

  let units = 0;
  let trxIndex = 0;
  const months: MarketValuationMonth[] = [];
  let { month, year } = { month: fromMonth, year: fromYear };
  for (let index = fromIndex; index <= toIndex; index++) {
    while (
      trxIndex < sorted.length &&
      timestampMonthIndex(sorted[trxIndex].date_timestamp) <= index
    ) {
      units += getUnitChange(sorted[trxIndex]);
      trxIndex++;
    }
    const heldUnits = Math.abs(units) < UNIT_EPSILON ? 0 : Math.max(0, units);
    const price = getMonthClose(closes, year, month);
    const cents =
      heldUnits === 0
        ? 0
        : price == null
          ? null
          : priceToValueCents(heldUnits, price, priceCurrency, mainCurrency);

    const current = existingByMonth.get(index);
    const isTyped = current != null && isTypedValuationSource(current.valuation_source);
    const result: MarketValuationResult =
      cents == null
        ? 'missing'
        : current == null
          ? 'add'
          : isTyped && !replaceTyped
            ? 'keep'
            : 'replace';

    months.push({
      month,
      year,
      current_value: current ? Number(current.current_value) / 100 : null,
      current_source: current?.valuation_source ?? null,
      units: heldUnits,
      price,
      computed_value: cents == null ? null : cents / 100,
      result,
    });
    ({ month, year } = DateTimeUtils.incrementMonthByX(month, year, 1));
  }
  return months;
};
