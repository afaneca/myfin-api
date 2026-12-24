import { MYFIN } from '../consts.js';
import DateTimeUtils from './DateTimeUtils.js';
import type { TransactionFlowData } from './ROICalculator.js';
import { UNIT_EPSILON, compareTransactionsByTime, getUnitChange } from './investmentFifo.js';

export type AssetValuationMode = 'manual' | 'cash' | 'price';
export const VALUATION_MODES: ReadonlyArray<AssetValuationMode> = ['manual', 'cash', 'price'];

/** Modes where MyFin works out each month's value ('auto' rows) instead of the user typing it. */
export const isComputedValuationMode = (mode: string | null | undefined) =>
  mode === 'cash' || mode === 'price';
export type ValuationSource = 'observed' | 'carried' | 'generated' | 'legacy' | 'auto';
export type CashValuationResult = 'add' | 'replace' | 'keep';

/** Values the user typed. Computed values never replace them unless asked to. */
export const TYPED_VALUATION_SOURCES: ReadonlyArray<ValuationSource> = ['observed', 'legacy'];

export const isTypedValuationSource = (source: string | null | undefined) =>
  TYPED_VALUATION_SOURCES.includes(source as ValuationSource);

export interface ExistingValuation {
  month: number;
  year: number;
  /** In cents. */
  current_value: number;
  valuation_source: ValuationSource;
}

/** What moved the balance in a month, in currency units. Interest is net of tax withheld from it. */
export interface CashValuationNote {
  interest: number;
  money_in: number;
  money_out: number;
  fees: number;
}

export interface CashValuationMonth {
  month: number;
  year: number;
  /** In currency units, null when the month has no value yet. */
  current_value: number | null;
  current_source: ValuationSource | null;
  computed_value: number;
  result: CashValuationResult;
  note: CashValuationNote;
}

interface CashValuationInput {
  /** Every transaction of the asset. Amounts in cents, as stored. */
  transactions: TransactionFlowData[];
  existing: ExistingValuation[];
  fromMonth: number;
  fromYear: number;
  toMonth: number;
  toYear: number;
  /** Balance in cents at the end of the month before fromMonth. */
  startValue?: number;
  /** Replace the months the user typed too. */
  replaceTyped?: boolean;
}

const toNumber = (value: bigint | number | string | null | undefined) => Number(value ?? 0);
const monthIndex = (year: number, month: number) => year * 12 + month;
const timestampMonthIndex = (timestamp: bigint | number) =>
  monthIndex(
    DateTimeUtils.getYearFromTimestamp(Number(timestamp)),
    DateTimeUtils.getMonthNumberFromTimestamp(Number(timestamp))
  );
const emptyNote = (): CashValuationNote => ({ interest: 0, money_in: 0, money_out: 0, fees: 0 });
const roundCents = (value: number) => Math.round(value);

/**
 * How a transaction changes the balance of a cash-like asset, in cents, where 1 unit is 1 unit of currency.
 * It follows the meaning MyFin's returns already give each transaction, so returns don't count anything twice:
 * - BUY adds the amount paid in. A BUY of 0 with units is old-style reinvested interest.
 * - SELL takes out the amount received.
 * - INCOME in units is interest added to the balance. INCOME as an amount was paid out elsewhere.
 * - Fees and costs in units were taken from the balance. Fees and costs as an amount were paid from elsewhere.
 */
export const getCashBalanceChange = (
  transaction: Pick<
    TransactionFlowData,
    'trx_type' | 'total_price' | 'units' | 'fees_taxes_amount' | 'fees_taxes_units'
  >
): { change: number; note: CashValuationNote } => {
  const note = emptyNote();
  const price = toNumber(transaction.total_price);
  const units = toNumber(transaction.units) * 100;
  const feeUnits = toNumber(transaction.fees_taxes_units) * 100;

  switch (transaction.trx_type) {
    case MYFIN.INVEST.TRX_TYPE.BUY:
      if (price === 0 && units > 0) note.interest += units;
      else note.money_in += price;
      break;
    case MYFIN.INVEST.TRX_TYPE.SELL:
      note.money_out += price;
      break;
    case MYFIN.INVEST.TRX_TYPE.INCOME:
      note.interest += units;
      break;
    case MYFIN.INVEST.TRX_TYPE.COST:
      note.fees += units;
      break;
  }

  if (feeUnits > 0) {
    // Tax withheld from interest is shown as less interest, any other fee in units as a fee.
    if (transaction.trx_type === MYFIN.INVEST.TRX_TYPE.INCOME) note.interest -= feeUnits;
    else note.fees += feeUnits;
  }

  return {
    change: note.interest + note.money_in - note.money_out - note.fees,
    note,
  };
};

/**
 * Works out the month-end value of a cash-like asset from its transactions:
 * previous value + money in + interest - money out - fees.
 * A month the user typed is kept, unless replaceTyped is set, and the months after it carry on from it.
 * A sale that leaves no units closes the balance at 0.
 */
export const calculateCashValuation = ({
  transactions,
  existing,
  fromMonth,
  fromYear,
  toMonth,
  toYear,
  startValue = 0,
  replaceTyped = false,
}: CashValuationInput): CashValuationMonth[] => {
  const sorted = [...transactions].sort(compareTransactionsByTime);
  const existingByMonth = new Map(existing.map((row) => [monthIndex(row.year, row.month), row]));
  const fromIndex = monthIndex(fromYear, fromMonth);
  const toIndex = monthIndex(toYear, toMonth);
  const tracksUnits = sorted.some((trx) => toNumber(trx.units) > 0);

  let units = 0;
  let trxIndex = 0;
  // Units held before the first month, so a later full sale is recognised.
  while (
    trxIndex < sorted.length &&
    timestampMonthIndex(sorted[trxIndex].date_timestamp) < fromIndex
  ) {
    units += getUnitChange(sorted[trxIndex]);
    trxIndex++;
  }

  const months: CashValuationMonth[] = [];
  let balance = startValue;
  let { month, year } = { month: fromMonth, year: fromYear };
  for (let index = fromIndex; index <= toIndex; index++) {
    const note = emptyNote();
    while (
      trxIndex < sorted.length &&
      timestampMonthIndex(sorted[trxIndex].date_timestamp) === index
    ) {
      const transaction = sorted[trxIndex];
      const { change, note: trxNote } = getCashBalanceChange(transaction);
      units += getUnitChange(transaction);
      balance += change;
      note.interest += trxNote.interest;
      note.money_in += trxNote.money_in;
      note.money_out += trxNote.money_out;
      note.fees += trxNote.fees;
      if (
        transaction.trx_type === MYFIN.INVEST.TRX_TYPE.SELL &&
        tracksUnits &&
        Math.abs(units) < UNIT_EPSILON
      ) {
        balance = 0;
      }
      trxIndex++;
    }
    balance = Math.max(0, roundCents(balance));

    const current = existingByMonth.get(index);
    const isTyped = current != null && isTypedValuationSource(current.valuation_source);
    const result: CashValuationResult =
      current == null ? 'add' : isTyped && !replaceTyped ? 'keep' : 'replace';

    months.push({
      month,
      year,
      current_value: current ? toNumber(current.current_value) / 100 : null,
      current_source: current?.valuation_source ?? null,
      computed_value: balance / 100,
      result,
      note: {
        interest: roundCents(note.interest) / 100,
        money_in: roundCents(note.money_in) / 100,
        money_out: roundCents(note.money_out) / 100,
        fees: roundCents(note.fees) / 100,
      },
    });

    // After a kept month, the next months carry on from the value the user typed.
    if (result === 'keep') balance = toNumber(current.current_value);

    ({ month, year } = DateTimeUtils.incrementMonthByX(month, year, 1));
  }

  return months;
};
