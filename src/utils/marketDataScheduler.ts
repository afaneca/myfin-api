import { isMarketDataEnabled } from '../services/marketData/index.js';
import MarketValuationService from '../services/marketValuationService.js';
import Logger from './Logger.js';

/** Market prices are fetched once a night, after most markets have closed. */
const RUN_HOUR = 22;
const RUN_MINUTE = 30;

let syncTimeout: ReturnType<typeof setTimeout> | null = null;

const getNextRunDelayMs = (now = new Date()) => {
  const nextRun = new Date(now);
  nextRun.setHours(RUN_HOUR, RUN_MINUTE, 0, 0);
  if (nextRun <= now) {
    nextRun.setDate(nextRun.getDate() + 1);
  }
  return nextRun.getTime() - now.getTime();
};

const runSync = async () => {
  const { symbols, failed } = await MarketValuationService.syncAll();
  Logger.addLog(`Market prices updated for ${symbols - failed} of ${symbols} symbol(s).`);
};

const scheduleNextRun = (delayMs: number) => {
  syncTimeout = setTimeout(async () => {
    try {
      await runSync();
    } catch (err) {
      Logger.addStringifiedLog(err, true);
    } finally {
      scheduleNextRun(getNextRunDelayMs());
    }
  }, delayMs);
};

const start = () => {
  if (syncTimeout) return;
  if (!isMarketDataEnabled()) {
    Logger.addLog('Market prices disabled (MARKET_DATA_ENABLED=false)');
    return;
  }
  const initialDelayMs = getNextRunDelayMs();
  Logger.addLog(`Market price update scheduled to run in ${initialDelayMs}ms.`);
  scheduleNextRun(initialDelayMs);
};

const stop = () => {
  if (!syncTimeout) return;
  clearTimeout(syncTimeout);
  syncTimeout = null;
};

export default {
  getNextRunDelayMs,
  runSync,
  start,
  stop,
};
