import {
  type MarketClose,
  MarketDataError,
  type MarketDataProvider,
  type MarketHistory,
  type MarketQuote,
  type MarketSplit,
  type MarketSymbol,
} from './types.js';

/**
 * Yahoo Finance, through its keyless chart and search endpoints. Every Yahoo request and every
 * detail of its responses lives in this file.
 */

const BASE_URL = 'https://query1.finance.yahoo.com';
const USER_AGENT = 'Mozilla/5.0';
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [1_000, 3_000];
const SEARCH_TYPES = new Set(['EQUITY', 'ETF', 'MUTUALFUND', 'CRYPTOCURRENCY', 'INDEX']);

/** Currencies Yahoo quotes in minor units, and the major unit they belong to. */
const MINOR_CURRENCIES: Record<string, { currency: string; divisor: number }> = {
  GBp: { currency: 'GBP', divisor: 100 },
  GBX: { currency: 'GBP', divisor: 100 },
  ZAc: { currency: 'ZAR', divisor: 100 },
  ILA: { currency: 'ILS', divisor: 100 },
};

export const normaliseCurrency = (currency: string | null | undefined) => {
  const minor = currency ? MINOR_CURRENCIES[currency] : undefined;
  if (minor) return minor;
  return { currency: (currency ?? '').toUpperCase(), divisor: 1 };
};

type Fetch = typeof fetch;
type Sleep = (ms: number) => Promise<void>;

interface YahooChartMeta {
  currency?: string;
  symbol?: string;
  exchangeName?: string;
  fullExchangeName?: string;
  longName?: string;
  shortName?: string;
  regularMarketPrice?: number;
  regularMarketTime?: number;
  gmtoffset?: number;
}

interface YahooChartResult {
  meta: YahooChartMeta;
  timestamp?: number[];
  indicators?: { quote?: Array<{ close?: Array<number | null> }> };
  events?: {
    splits?: Record<string, { date: number; numerator: number; denominator: number }>;
  };
}

/** A timestamp as a day in the exchange's time zone. */
const toExchangeDate = (timestamp: number, gmtOffset = 0) =>
  new Date((timestamp + gmtOffset) * 1000).toISOString().slice(0, 10);

const toTimestamp = (date: string) => Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);

/**
 * Yahoo adjusts past closes for every split after them. This puts the real price of each day
 * back by multiplying a close by the ratio of every split dated after it.
 */
export const unadjustForSplits = (closes: MarketClose[], splits: MarketSplit[]) =>
  closes.map(({ date, close }) => {
    let factor = 1;
    for (const split of splits) {
      if (split.date > date && split.denominator > 0) {
        factor *= split.numerator / split.denominator;
      }
    }
    return { date, close: close * factor };
  });

export class YahooProvider implements MarketDataProvider {
  readonly id = 'yahoo';

  constructor(
    private readonly fetchFn: Fetch = (input, init) => fetch(input, init),
    private readonly sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  private async request(path: string): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchFn(`${BASE_URL}${path}`, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (err) {
        if (attempt < RETRY_DELAYS_MS.length) {
          await this.sleep(RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw new MarketDataError('unavailable', `Yahoo Finance did not answer: ${String(err)}`);
      }
      if (response.status === 404) {
        throw new MarketDataError('not_found', 'Yahoo Finance does not know this symbol.');
      }
      const retryable =
        response.status === 429 || response.status === 403 || response.status >= 500;
      if (retryable && attempt < RETRY_DELAYS_MS.length) {
        await this.sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      if (!response.ok) {
        throw new MarketDataError('unavailable', `Yahoo Finance answered ${response.status}.`);
      }
      return response.json();
    }
  }

  private async chart(symbol: string, query: string): Promise<YahooChartResult> {
    const body = (await this.request(
      `/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`
    )) as { chart?: { result?: YahooChartResult[] | null; error?: { code?: string } | null } };
    const result = body?.chart?.result?.[0];
    if (!result?.meta) {
      if (body?.chart?.error?.code === 'Not Found' || body?.chart?.result === null) {
        throw new MarketDataError('not_found', 'Yahoo Finance does not know this symbol.');
      }
      throw new MarketDataError('unavailable', 'Yahoo Finance sent an unexpected answer.');
    }
    return result;
  }

  async search(query: string): Promise<MarketSymbol[]> {
    const body = (await this.request(
      `/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0`
    )) as {
      quotes?: Array<{
        symbol?: string;
        longname?: string;
        shortname?: string;
        exchDisp?: string;
        exchange?: string;
        quoteType?: string;
      }>;
    };
    return (body?.quotes ?? [])
      .filter((quote) => quote.symbol && SEARCH_TYPES.has(quote.quoteType ?? ''))
      .map((quote) => ({
        symbol: quote.symbol as string,
        name: quote.longname ?? quote.shortname ?? null,
        exchange: quote.exchDisp ?? quote.exchange ?? null,
        type: quote.quoteType ?? null,
      }));
  }

  async getQuote(symbol: string): Promise<MarketQuote> {
    const { meta } = await this.chart(symbol, 'interval=1d&range=5d');
    if (meta.regularMarketPrice == null || !meta.currency) {
      throw new MarketDataError('not_found', 'Yahoo Finance has no price for this symbol.');
    }
    const { currency, divisor } = normaliseCurrency(meta.currency);
    return {
      symbol: meta.symbol ?? symbol,
      currency,
      price: meta.regularMarketPrice / divisor,
      date: toExchangeDate(
        meta.regularMarketTime ?? Math.floor(Date.now() / 1000),
        meta.gmtoffset ?? 0
      ),
      exchange: meta.fullExchangeName ?? meta.exchangeName ?? null,
      name: meta.longName ?? meta.shortName ?? null,
    };
  }

  async getDailyHistory(symbol: string, from: string): Promise<MarketHistory> {
    // The period always ends now, so every split after a close is in the answer and can be undone.
    const period1 = toTimestamp(from);
    const period2 = Math.floor(Date.now() / 1000) + 86_400;
    const result = await this.chart(
      symbol,
      `interval=1d&period1=${period1}&period2=${period2}&events=split`
    );
    const gmtOffset = result.meta.gmtoffset ?? 0;
    const { currency, divisor } = normaliseCurrency(result.meta.currency);
    const timestamps = result.timestamp ?? [];
    const rawCloses = result.indicators?.quote?.[0]?.close ?? [];
    const byDate = new Map<string, number>();
    timestamps.forEach((timestamp, index) => {
      const close = rawCloses[index];
      // Days without trading come back with a null close.
      if (close == null || !Number.isFinite(close) || close <= 0) return;
      byDate.set(toExchangeDate(timestamp, gmtOffset), close / divisor);
    });
    const splits: MarketSplit[] = Object.values(result.events?.splits ?? {})
      .filter((split) => split.numerator > 0 && split.denominator > 0)
      .map((split) => ({
        date: toExchangeDate(split.date, gmtOffset),
        numerator: split.numerator,
        denominator: split.denominator,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const closes = [...byDate.entries()]
      .map(([date, close]) => ({ date, close }))
      .sort((a, b) => a.date.localeCompare(b.date));
    return {
      symbol: result.meta.symbol ?? symbol,
      currency,
      closes: unadjustForSplits(closes, splits),
      splits,
    };
  }
}
