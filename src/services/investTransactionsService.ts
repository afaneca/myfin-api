import { performDatabaseRequest, prisma } from '../config/prisma.js';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import type { invest_transactions_type } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import ConvertUtils from '../utils/convertUtils.js';
import InvestAssetService from './investAssetService.js';
import MarketValuationService from './marketValuationService.js';

const getAllTransactionsForUser = async (userId: bigint, dbClient = prisma) =>
  dbClient.$queryRaw`SELECT transaction_id, date_timestamp, invest_transactions.type as 'trx_type', invest_assets.type as 'asset_type', note, (total_price/100) as 'total_price', invest_transactions.units, invest_assets_asset_id, name, ticker, broker, invest_assets.asset_id, (fees_taxes_amount / 100) as 'fees_taxes_amount', fees_taxes_units
  FROM invest_transactions INNER JOIN invest_assets ON invest_assets.asset_id = invest_assets_asset_id
  WHERE users_user_id = ${userId} ORDER BY date_timestamp DESC;`;

const getFilteredTrxByPage = async (
  userId: bigint,
  page: number,
  pageSize: number,
  searchQuery: string
) => {
  const query = `%${searchQuery}%`;
  const offsetValue = page * pageSize;

  // main query for list of results (limited by pageSize and offsetValue)
  const mainQuery = prisma.$queryRaw`SELECT transaction_id,
                                            date_timestamp,
                                            invest_transactions.type as 'trx_type', invest_assets.type as 'asset_type', note,
                                            (total_price / 100) as 'total_price', invest_transactions.units,
                                            invest_assets_asset_id,
                                            name,
                                            ticker,
                                            broker,
                                            invest_assets.asset_id,
                                            (fees_taxes_amount / 100) as 'fees_taxes_amount', fees_taxes_units
                                     FROM invest_transactions
                                            INNER JOIN invest_assets ON invest_assets.asset_id = invest_assets_asset_id
                                     WHERE users_user_id = ${userId}
                                       AND (note LIKE
                                            ${query} OR
                                            invest_assets.type LIKE ${query}
                                       OR invest_transactions.type LIKE ${query}
                                       OR total_price LIKE ${query}
                                       OR (total_price / 100) LIKE ${query}
                                       OR name LIKE ${query}
                                       OR ticker LIKE ${query}
                                       OR broker LIKE ${query}
                                       OR fees_taxes_amount LIKE ${query}
                                       OR (fees_taxes_amount / 100) LIKE ${query}
                                       OR fees_taxes_units LIKE ${query}
                                       OR (fees_taxes_units) LIKE ${query})
                                     GROUP BY transaction_id
                                     ORDER BY date_timestamp
                                       DESC
                                       LIMIT ${pageSize}
                                     OFFSET ${offsetValue}`;

  // count of total of filtered results
  const countQuery = prisma.$queryRaw`SELECT count(*) as 'count'
                                      FROM (SELECT transaction_id, date_timestamp, invest_transactions.type as 'trx_type', 
                                        invest_assets.type as 'asset_type', note, (total_price/100) as 'total_price', invest_transactions.units, 
                                        invest_assets_asset_id, name, ticker, broker, invest_assets.asset_id, (fees_taxes_amount / 100) as 'fees_taxes_amount', fees_taxes_units 
                                     FROM invest_transactions
                                            INNER JOIN invest_assets ON invest_assets.asset_id = invest_assets_asset_id
                                     WHERE users_user_id = ${userId}
                                       AND (note LIKE
                                            ${query} OR
                                            invest_assets.type LIKE ${query}
                                       OR invest_transactions.type LIKE ${query}
                                       OR total_price LIKE ${query}
                                       OR (total_price/100) LIKE ${query}
                                       OR name LIKE ${query}
                                       OR ticker LIKE ${query}
                                       OR broker LIKE ${query}
                                       OR fees_taxes_amount LIKE ${query}
                                       OR (fees_taxes_amount / 100) LIKE ${query}
                                       OR fees_taxes_units LIKE ${query}
                                       OR (fees_taxes_units) LIKE ${query})
                                     GROUP BY transaction_id) trx`;

  const totalCountQuery = prisma.$queryRaw`SELECT count(*) as 'count'
                                           FROM (SELECT transaction_id, date_timestamp, invest_transactions.type as 'trx_type', 
                                        invest_assets.type as 'asset_type', note, (total_price/100) as 'total_price', invest_transactions.units, 
                                        invest_assets_asset_id, name, ticker, broker, invest_assets.asset_id, (fees_taxes_amount / 100) as 'fees_taxes_amount', fees_taxes_units 
                                     FROM invest_transactions
                                            INNER JOIN invest_assets ON invest_assets.asset_id = invest_assets_asset_id
                                     WHERE users_user_id = ${userId}
                                     GROUP BY transaction_id) trx`;

  const [mainQueryResult, countQueryResult, totalCountQueryResult] = await prisma.$transaction([
    mainQuery,
    countQuery,
    totalCountQuery,
  ]);
  return {
    results: mainQueryResult,
    filtered_count: countQueryResult[0].count,
    total_count: totalCountQueryResult[0].count,
  };
};

const getTransactionForUser = async (userId: bigint, trxId: bigint, dbClient = prisma) =>
  performDatabaseRequest(async (prismaTx) => {
    const result = await prismaTx.$queryRaw`SELECT * FROM invest_transactions 
INNER JOIN invest_assets ON invest_assets_asset_id = invest_assets.asset_id
WHERE  transaction_id = ${trxId} AND users_user_id = ${userId}`;

    if (!result || !Array.isArray(result) || result.length < 1) return null;
    return result[0];
  }, dbClient);

export function validateInvestmentAmounts(
  type: invest_transactions_type,
  units: number,
  totalPrice: number
) {
  if (type !== MYFIN.INVEST.TRX_TYPE.INCOME && type !== MYFIN.INVEST.TRX_TYPE.COST) return;
  if (units > 0 && totalPrice > 0) {
    throw APIError.notAcceptable(
      type === MYFIN.INVEST.TRX_TYPE.INCOME
        ? 'Income transactions cannot have both units and total price set.'
        : 'Cost transactions cannot have both units and total price set.'
    );
  }
  if (units < 0 || totalPrice < 0 || (units === 0 && totalPrice === 0)) {
    throw APIError.notAcceptable('Enter a positive amount or a positive number of units.');
  }
}

const updateTransaction = async (
  userId: bigint,
  trxId: bigint,
  assetId: bigint,
  dateTimestamp: bigint,
  note: string,
  totalPrice: number,
  units: number,
  feesAmount: number,
  feesUnits: number,
  type: invest_transactions_type,
  dbClient = undefined
) => {
  let oldDateTimestamp = dateTimestamp;
  let oldAssetId = assetId;
  await performDatabaseRequest(async (prismaTx) => {
    const oldTrx = await getTransactionForUser(userId, trxId, prismaTx);
    if (!(await InvestAssetService.doesAssetBelongToUser(userId, assetId, prismaTx)) || !oldTrx) {
      throw APIError.notAuthorized();
    }
    validateInvestmentAmounts(type, units, totalPrice);
    oldDateTimestamp = BigInt(oldTrx.date_timestamp);
    oldAssetId = BigInt(oldTrx.invest_assets_asset_id);

    await prismaTx.invest_transactions.update({
      where: { transaction_id: trxId },
      data: {
        date_timestamp: dateTimestamp,
        units,
        fees_taxes_amount: ConvertUtils.convertFloatToBigInteger(feesAmount),
        fees_taxes_units: feesUnits,
        total_price: ConvertUtils.convertFloatToBigInteger(totalPrice),
        note,
        type,
        invest_assets_asset_id: assetId,
        updated_at: DateTimeUtils.getCurrentUnixTimestamp(),
      },
    });
  }, dbClient);

  if (oldAssetId !== assetId) {
    // The trx moved to another asset, so the original asset must drop it from its old date onwards
    await recalculateAssetSnapshotsFrom(oldAssetId, oldDateTimestamp);
    await recalculateAssetSnapshotsFrom(assetId, dateTimestamp);
    await MarketValuationService.afterTransactionChange(oldAssetId, oldDateTimestamp);
    await MarketValuationService.afterTransactionChange(assetId, dateTimestamp);
  } else {
    // Recalculate snapshot from the earlier of the old and new dates, so a trx moved
    // to a later date is removed from the months it no longer belongs to
    const fromTimestamp = dateTimestamp < oldDateTimestamp ? dateTimestamp : oldDateTimestamp;
    await recalculateAssetSnapshotsFrom(assetId, fromTimestamp);
    await MarketValuationService.afterTransactionChange(assetId, fromTimestamp);
  }
};

const recalculateAssetSnapshotsFrom = async (assetId: bigint, fromTimestamp: bigint) => {
  const latestSnapshot = await InvestAssetService.recalculateSnapshotForAssetsIncrementally(
    assetId,
    Number(fromTimestamp) - 1,
    DateTimeUtils.getCurrentUnixTimestamp() + 1,
    prisma
  );
  await InvestAssetService.recalculateCashValuationFrom(assetId, fromTimestamp, prisma);
  await MarketValuationService.recalculateFrom(assetId, fromTimestamp, prisma);

  await prisma.invest_assets.update({
    where: {
      asset_id: assetId,
    },
    data: {
      units: latestSnapshot.units,
    },
  });
};

const createTransaction = async (
  userId: bigint,
  assetId: bigint,
  dateTimestamp: bigint,
  note: string,
  totalPrice: number,
  units: number,
  feesAmount: number,
  feesUnits: number,
  type: invest_transactions_type,
  dbClient = undefined
) => {
  await createTransactionInDb(
    userId,
    assetId,
    dateTimestamp,
    note,
    totalPrice,
    units,
    feesAmount,
    feesUnits,
    type,
    dbClient
  );
  // Only outside a caller's own database transaction: this may fetch missing prices.
  if (dbClient === undefined) {
    await MarketValuationService.afterTransactionChange(assetId, dateTimestamp);
  }
};

const createTransactionInDb = async (
  userId: bigint,
  assetId: bigint,
  dateTimestamp: bigint,
  note: string,
  totalPrice: number,
  units: number,
  feesAmount: number,
  feesUnits: number,
  type: invest_transactions_type,
  dbClient = undefined
) =>
  performDatabaseRequest(async (prismaTx) => {
    if (!(await InvestAssetService.doesAssetBelongToUser(userId, assetId, prismaTx))) {
      throw APIError.notAuthorized();
    }

    validateInvestmentAmounts(type, units, totalPrice);

    await prismaTx.invest_transactions.create({
      data: {
        date_timestamp: dateTimestamp,
        units,
        fees_taxes_amount: ConvertUtils.convertFloatToBigInteger(feesAmount),
        fees_taxes_units: feesUnits,
        total_price: ConvertUtils.convertFloatToBigInteger(totalPrice),
        note,
        type,
        invest_assets_asset_id: assetId,
        created_at: DateTimeUtils.getCurrentUnixTimestamp(),
        updated_at: DateTimeUtils.getCurrentUnixTimestamp(),
      },
    });

    // Recalculate snapshot - create separate transaction, since it depends on the execution of the previous operations
    const latestSnapshot = await InvestAssetService.recalculateSnapshotForAssetsIncrementally(
      assetId,
      Number(dateTimestamp) - 1,
      DateTimeUtils.getCurrentUnixTimestamp() + 1,
      prismaTx
    );
    await InvestAssetService.recalculateCashValuationFrom(assetId, dateTimestamp, prismaTx);
    await MarketValuationService.recalculateFrom(assetId, dateTimestamp, prismaTx);
    //Logger.addLog(`Latest snapshot: ${JSON.stringify(latestSnapshot)}`);
    await prismaTx.invest_assets.update({
      where: {
        asset_id: assetId,
      },
      data: {
        units: latestSnapshot.units,
      },
    });
  }, dbClient);

const deleteTransaction = async (userId: bigint, trxId: bigint, dbClient = undefined) => {
  const transaction = await performDatabaseRequest(async (prismaTx) => {
    const trx = await getTransactionForUser(userId, trxId, prismaTx);
    if (!trx) {
      throw APIError.notAuthorized();
    }

    await prismaTx.invest_transactions.delete({
      where: {
        transaction_id: trxId,
      },
    });

    return trx;
  }, dbClient);

  // Recalculate snapshot
  const latestSnapshot = await InvestAssetService.recalculateSnapshotForAssetsIncrementally(
    transaction.invest_assets_asset_id,
    Number(transaction.date_timestamp) - 1,
    DateTimeUtils.getCurrentUnixTimestamp() + 1,
    prisma
  );
  await InvestAssetService.recalculateCashValuationFrom(
    transaction.invest_assets_asset_id,
    transaction.date_timestamp,
    prisma
  );
  await MarketValuationService.recalculateFrom(
    transaction.invest_assets_asset_id,
    transaction.date_timestamp,
    prisma
  );
  await MarketValuationService.afterTransactionChange(
    transaction.invest_assets_asset_id,
    transaction.date_timestamp
  );
  //Logger.addLog(`Latest snapshot: ${JSON.stringify(latestSnapshot)}`);
  await prisma.invest_assets.update({
    where: {
      asset_id: transaction.invest_assets_asset_id,
    },
    data: {
      units: latestSnapshot.units,
    },
  });
};

const deleteAllTransactionsForUser = async (userId: bigint, dbClient = prisma) => {
  return dbClient.$queryRaw`DELETE invest_transactions FROM invest_transactions 
LEFT JOIN invest_assets ON invest_assets.asset_id = invest_transactions.invest_assets_asset_id
WHERE users_user_id = ${userId}`;
};

/**
 * Get all invest transactions for a user between two timestamps
 * Used for accurate ROI calculations with actual transaction dates
 *
 * @param userId User ID
 * @param fromTimestamp Start timestamp (inclusive)
 * @param toTimestamp End timestamp (inclusive)
 * @param dbClient Database client
 * @returns Array of transactions with date_timestamp, type, total_price, fees_taxes_amount, fees_taxes_units, and asset_id
 */
const getAllTransactionsForUserBetweenDates = async (
  userId: bigint,
  fromTimestamp: bigint | number,
  toTimestamp: bigint | number,
  dbClient = prisma
) =>
  dbClient.$queryRaw`SELECT 
    transaction_id, 
    date_timestamp, 
    invest_transactions.type as trx_type, 
    total_price,
    invest_transactions.units,
    fees_taxes_amount,
    fees_taxes_units,
    invest_assets_asset_id as asset_id
  FROM invest_transactions 
  INNER JOIN invest_assets ON invest_assets.asset_id = invest_assets_asset_id
  WHERE users_user_id = ${userId} 
    AND date_timestamp >= ${fromTimestamp} 
    AND date_timestamp <= ${toTimestamp}
  ORDER BY date_timestamp ASC`;

export default {
  getAllTransactionsForUser,
  getFilteredTrxByPage,
  updateTransaction,
  createTransaction,
  deleteTransaction,
  deleteAllTransactionsForUser,
  getAllTransactionsForUserBetweenDates,
};
