import type { MarketDataProvider, MarketQuote, MarketSymbol } from './types.js';
import { YahooProvider } from './yahooProvider.js';

export * from './types.js';

const CACHE_TTL_MS = 3 * 60 * 60 * 1000;

/** Market prices are on unless the server sets MARKET_DATA_ENABLED=false. */
export const isMarketDataEnabled = () =>
  (process.env.MARKET_DATA_ENABLED ?? 'true').trim().toLowerCase() !== 'false';

let provider: MarketDataProvider = new YahooProvider();
const searchCache = new Map<string, { at: number; value: MarketSymbol[] }>();
const quoteCache = new Map<string, { at: number; value: MarketQuote }>();

export const getMarketDataProvider = () => provider;

/** Swaps the provider, e.g. for a mock in tests. Clears the caches. */
export const setMarketDataProvider = (next: MarketDataProvider) => {
  provider = next;
  clearMarketDataCache();
};

export const clearMarketDataCache = () => {
  searchCache.clear();
  quoteCache.clear();
};

const cached = async <T>(
  cache: Map<string, { at: number; value: T }>,
  key: string,
  load: () => Promise<T>
) => {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
};

/** Search and quotes are kept in memory for a few hours, as many users ask for the same ones. */
export const searchSymbols = (query: string) =>
  cached(searchCache, query.trim().toLowerCase(), () => provider.search(query.trim()));

export const getQuote = (symbol: string) =>
  cached(quoteCache, symbol.trim().toUpperCase(), () => provider.getQuote(symbol.trim()));
