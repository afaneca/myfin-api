import { prisma } from '../config/prisma.js';
import { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import type { StoredClose } from '../utils/marketValuation.js';
import { type MarketHistory, type MarketSplit, getMarketDataProvider } from './marketData/index.js';

/**
 * The shared store of market prices (market_prices, market_splits). It holds public prices only,
 * one copy per symbol for every user, so a symbol is fetched once however many assets use it.
 */

const CHUNK_SIZE = 500;

const today = () => new Date().toISOString().slice(0, 10);
const daysBefore = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);

const providerId = () => getMarketDataProvider().id;

const saveHistory = async (symbol: string, history: MarketHistory, dbClient = prisma) => {
  const provider = providerId();
  const now = DateTimeUtils.getCurrentUnixTimestamp();
  for (let start = 0; start < history.closes.length; start += CHUNK_SIZE) {
    const rows = history.closes
      .slice(start, start + CHUNK_SIZE)
      .map(
        (close) =>
          Prisma.sql`(${provider}, ${symbol}, ${close.date}, ${close.close}, ${history.currency}, ${now})`
      );
    await dbClient.$executeRaw`INSERT INTO market_prices (provider, symbol, date, close, currency, fetched_at)
                               VALUES ${Prisma.join(rows)}
                               ON DUPLICATE KEY UPDATE close = VALUES(close), currency = VALUES(currency), fetched_at = VALUES(fetched_at)`;
  }
  if (history.splits.length === 0) return;
  const known = new Set(
    (
      await dbClient.market_splits.findMany({
        where: { provider, symbol },
        select: { date: true },
      })
    ).map((row) => row.date)
  );
  for (const split of history.splits) {
    if (known.has(split.date)) continue;
    await dbClient.market_splits.create({
      data: {
        provider,
        symbol,
        date: split.date,
        numerator: split.numerator,
        denominator: split.denominator,
        fetched_at: now,
      },
    });
    // A split MyFin learns about after an asset was linked changes how many units it holds:
    // warn on those assets until the user records the new units.
    await dbClient.invest_assets.updateMany({
      where: {
        valuation_mode: 'price',
        price_symbol: symbol,
        price_linked_at: { lt: Math.floor(Date.parse(`${split.date}T00:00:00Z`) / 1000) },
      },
      data: { price_status: 'split' },
    });
  }
};

/** Fetches daily closes of a symbol from `from` to today and stores them. */
const fetchAndStore = async (symbol: string, from: string, dbClient = prisma) => {
  const history = await getMarketDataProvider().getDailyHistory(symbol, from);
  await saveHistory(symbol, history, dbClient);
  return history;
};

const getStoredRange = async (symbol: string, dbClient = prisma) => {
  const range = await dbClient.market_prices.aggregate({
    where: { provider: providerId(), symbol },
    _min: { date: true },
    _max: { date: true },
  });
  return { first: range._min.date, last: range._max.date };
};

/**
 * Makes sure the store has the closes of a symbol from `from` (YYYY-MM-DD) to today, fetching only
 * what is missing at either end. Returns whether anything was fetched.
 */
const ensureHistory = async (symbol: string, from: string, dbClient = prisma) => {
  const start = daysBefore(from, 10);
  const { first, last } = await getStoredRange(symbol, dbClient);
  if (!first || !last) {
    await fetchAndStore(symbol, start, dbClient);
    return true;
  }
  let fetched = false;
  if (first > from) {
    // Older months: the period runs to today anyway, so the closes are un-adjusted correctly.
    await fetchAndStore(symbol, start, dbClient);
    fetched = true;
  } else if (last < daysBefore(today(), 1)) {
    await fetchAndStore(symbol, daysBefore(last, 3), dbClient);
    fetched = true;
  }
  return fetched;
};

/**
 * The nightly fetch of a symbol: the last 10 days, or from the latest stored close if that is
 * older, so a few missed nights leave no gap. Recent closes are always fetched again, as the
 * latest day's close can still change.
 */
const fetchRecent = async (symbol: string, dbClient = prisma) => {
  const { last } = await getStoredRange(symbol, dbClient);
  const tenDaysAgo = daysBefore(today(), 10);
  const from = last && last < tenDaysAgo ? daysBefore(last, 3) : tenDaysAgo;
  return fetchAndStore(symbol, from, dbClient);
};

const getStoredCloses = async (
  symbol: string,
  from: string,
  dbClient = prisma
): Promise<StoredClose[]> => {
  const rows = await dbClient.market_prices.findMany({
    where: { provider: providerId(), symbol, date: { gte: daysBefore(from, 15) } },
    select: { date: true, close: true },
    orderBy: { date: 'asc' },
  });
  return rows.map((row) => ({ date: row.date, close: Number(row.close) }));
};

const getSplits = async (
  symbol: string,
  afterDate: string,
  dbClient = prisma
): Promise<MarketSplit[]> => {
  const rows = await dbClient.market_splits.findMany({
    where: { provider: providerId(), symbol, date: { gt: afterDate } },
    orderBy: { date: 'asc' },
  });
  return rows.map((row) => ({
    date: row.date,
    numerator: Number(row.numerator),
    denominator: Number(row.denominator),
  }));
};

export default {
  ensureHistory,
  fetchAndStore,
  fetchRecent,
  getStoredCloses,
  getSplits,
  today,
  daysBefore,
};
