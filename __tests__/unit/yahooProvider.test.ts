import { describe, expect, test } from 'vitest';
import { MarketDataError } from '../../src/services/marketData/types.js';
import {
  YahooProvider,
  normaliseCurrency,
  unadjustForSplits,
} from '../../src/services/marketData/yahooProvider.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** 1 Jan 2026 00:00 UTC, and days after it. */
const T0 = Date.UTC(2026, 0, 1) / 1000;
const dayTs = (days: number, hourUtc = 8) => T0 + days * 86_400 + hourUtc * 3600;

const chart = (meta: object, timestamps: number[], closes: Array<number | null>, splits = {}) => ({
  chart: {
    result: [
      {
        meta,
        timestamp: timestamps,
        indicators: { quote: [{ close: closes }] },
        events: { splits },
      },
    ],
    error: null,
  },
});

const providerWith = (responses: Response[]) => {
  const calls: string[] = [];
  const provider = new YahooProvider(
    async (input) => {
      calls.push(String(input));
      const next = responses.shift();
      if (!next) throw new Error('no more responses');
      return next;
    },
    async () => undefined
  );
  return { provider, calls };
};

describe('Yahoo Finance provider', () => {
  test('turns pence into pounds', () => {
    expect(normaliseCurrency('GBp')).toEqual({ currency: 'GBP', divisor: 100 });
    expect(normaliseCurrency('GBX')).toEqual({ currency: 'GBP', divisor: 100 });
    expect(normaliseCurrency('eur')).toEqual({ currency: 'EUR', divisor: 1 });
  });

  test('a quote in pence is returned in pounds', async () => {
    const { provider } = providerWith([
      json(
        chart(
          {
            currency: 'GBp',
            symbol: 'TEST.L',
            regularMarketPrice: 1250,
            regularMarketTime: dayTs(5, 16),
            gmtoffset: 0,
            fullExchangeName: 'LSE',
          },
          [],
          []
        )
      ),
    ]);
    expect(await provider.getQuote('TEST.L')).toEqual({
      symbol: 'TEST.L',
      currency: 'GBP',
      price: 12.5,
      date: '2026-01-06',
      exchange: 'LSE',
      name: null,
    });
  });

  test('history skips empty days, uses the exchange time zone and undoes splits', async () => {
    // A 10:1 split on day 3: Yahoo shows the days before it divided by 10.
    const { provider, calls } = providerWith([
      json(
        chart(
          { currency: 'EUR', symbol: 'TEST.DE', gmtoffset: 3600 },
          [dayTs(0, 23), dayTs(1), dayTs(2), dayTs(3), dayTs(4)],
          [10, null, 11, 120, 130],
          { [dayTs(3, 13)]: { date: dayTs(3, 13), numerator: 10, denominator: 1 } }
        )
      ),
    ]);
    const history = await provider.getDailyHistory('TEST.DE', '2026-01-01');

    expect(calls[0]).toContain('/v8/finance/chart/TEST.DE?interval=1d&period1=');
    expect(calls[0]).toContain('events=split');
    expect(history.currency).toBe('EUR');
    expect(history.splits).toEqual([{ date: '2026-01-04', numerator: 10, denominator: 1 }]);
    expect(history.closes).toEqual([
      // 23:00 UTC on day 0 is the next day in the exchange's time zone.
      { date: '2026-01-02', close: 100 },
      { date: '2026-01-03', close: 110 },
      { date: '2026-01-04', close: 120 },
      { date: '2026-01-05', close: 130 },
    ]);
  });

  test('undoes several splits', () => {
    expect(
      unadjustForSplits(
        [
          { date: '2026-01-01', close: 1 },
          { date: '2026-02-01', close: 2 },
          { date: '2026-03-01', close: 4 },
        ],
        [
          { date: '2026-01-15', numerator: 2, denominator: 1 },
          { date: '2026-02-15', numerator: 3, denominator: 1 },
        ]
      )
    ).toEqual([
      { date: '2026-01-01', close: 6 },
      { date: '2026-02-01', close: 6 },
      { date: '2026-03-01', close: 4 },
    ]);
  });

  test('retries when Yahoo asks to slow down, then gives up', async () => {
    const { provider, calls } = providerWith([
      json({}, 429),
      json(chart({ currency: 'EUR', regularMarketPrice: 50, gmtoffset: 0 }, [], [])),
    ]);
    expect((await provider.getQuote('TEST.DE')).price).toBe(50);
    expect(calls).toHaveLength(2);

    const failing = providerWith([json({}, 429), json({}, 403), json({}, 429)]);
    await expect(failing.provider.getQuote('TEST.DE')).rejects.toMatchObject({
      kind: 'unavailable',
    });
    expect(failing.calls).toHaveLength(3);
  });

  test('an unknown symbol is not found', async () => {
    const { provider } = providerWith([
      json({ chart: { result: null, error: { code: 'Not Found' } } }, 404),
    ]);
    const error = await provider.getQuote('NOPE').catch((err) => err);
    expect(error).toBeInstanceOf(MarketDataError);
    expect(error.kind).toBe('not_found');
  });

  test('search keeps listings and drops news, options and the like', async () => {
    const { provider } = providerWith([
      json({
        quotes: [
          {
            symbol: 'TEST.DE',
            longname: 'Test World ETF',
            exchDisp: 'XETRA',
            quoteType: 'ETF',
          },
          { symbol: 'TEST240621C00100000', quoteType: 'OPTION' },
          { symbol: 'TEST.SG', exchange: 'STU', quoteType: 'MUTUALFUND' },
        ],
      }),
    ]);
    expect(await provider.search('test')).toEqual([
      { symbol: 'TEST.DE', name: 'Test World ETF', exchange: 'XETRA', type: 'ETF' },
      { symbol: 'TEST.SG', name: null, exchange: 'STU', type: 'MUTUALFUND' },
    ]);
  });
});
