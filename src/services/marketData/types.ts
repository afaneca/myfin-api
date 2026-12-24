/**
 * The contract every market data source implements. Nothing outside this folder knows which
 * provider is in use, so a provider can be fixed or replaced without touching the rest of MyFin.
 */

export interface MarketSymbol {
  symbol: string;
  name: string | null;
  /** Where the listing trades, e.g. "XETRA". */
  exchange: string | null;
  /** e.g. ETF, EQUITY, CRYPTOCURRENCY. */
  type: string | null;
}

export interface MarketQuote {
  symbol: string;
  /** ISO code in major units (pence are already turned into pounds). */
  currency: string;
  price: number;
  /** The day of the price, in the exchange's time zone (YYYY-MM-DD). */
  date: string;
  exchange: string | null;
  name: string | null;
}

export interface MarketClose {
  /** YYYY-MM-DD in the exchange's time zone. */
  date: string;
  /** The real closing price on that day, not adjusted for later splits. */
  close: number;
}

export interface MarketSplit {
  /** YYYY-MM-DD in the exchange's time zone. */
  date: string;
  numerator: number;
  denominator: number;
}

export interface MarketHistory {
  symbol: string;
  currency: string;
  closes: MarketClose[];
  splits: MarketSplit[];
}

export interface MarketDataProvider {
  /** Stored with every price, so prices from different providers never mix. */
  readonly id: string;
  search(query: string): Promise<MarketSymbol[]>;
  getQuote(symbol: string): Promise<MarketQuote>;
  /** Daily closes from `from` (YYYY-MM-DD) to today, with the splits in that period. */
  getDailyHistory(symbol: string, from: string): Promise<MarketHistory>;
}

export type MarketDataErrorKind = 'not_found' | 'unavailable';

export class MarketDataError extends Error {
  readonly kind: MarketDataErrorKind;

  constructor(kind: MarketDataErrorKind, message: string) {
    super(message);
    this.name = 'MarketDataError';
    this.kind = kind;
  }
}
