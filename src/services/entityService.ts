import { prisma } from '../config/prisma.js';
import type { Prisma } from '../generated/prisma/client.js';
import DateTimeUtils from '../utils/DateTimeUtils.js';
import { buildExcludedAccountsSqlFilter } from '../utils/excludedAccountsSqlFilter.js';
import { notMarketChangeSql } from '../utils/marketChangesSql.js';
import { yearlyTransactionOwnershipFilter } from '../utils/yearlyTransactionOwnershipFilter.js';

export interface Entity {
  entity_id?: bigint;
  name?: string;
  users_user_id?: bigint;
}

/**
 * Fetches all entities associated with ***userId***.
 * @param userId - user id
 * @param selectAttributes - entity attributes to be returned. *Undefined* will return them all.
 * @param dbClient - the db client
 */
const getAllEntitiesForUser = async (
  userId: bigint,
  selectAttributes = undefined,
  dbClient = prisma
): Promise<Array<Prisma.entitiesWhereInput>> =>
  dbClient.entities.findMany({
    where: { users_user_id: userId },
    select: selectAttributes,
  });

const createEntity = async (entity: Entity, dbClient = prisma) => {
  return dbClient.entities.create({
    data: { name: entity.name, users_user_id: entity.users_user_id },
  });
};

const deleteEntity = async (userId: bigint, entityId: number, dbClient = prisma) =>
  dbClient.entities.delete({
    where: {
      users_user_id: userId,
      entity_id: entityId,
    },
  });

const updateEntity = async (
  userId: bigint,
  entityId: number,
  entity: Prisma.entitiesUpdateInput,
  dbClient = prisma
) =>
  dbClient.entities.update({
    where: {
      users_user_id: userId,
      entity_id: entityId,
    },
    data: { name: entity.name },
  });

const getCountOfUserEntities = async (userId, dbClient = prisma) =>
  dbClient.entities.count({
    where: { users_user_id: userId },
  });

const getAmountForEntityInPeriod = async (
  entityId: number | bigint,
  fromDate: number,
  toDate: number,
  includeTransfers = true,
  dbClient = prisma,
  userId?: bigint
): Promise<{ entity_balance_credit: number; entity_balance_debit: number }> => {
  /*  Logger.addLog(
           `Entity: ${entityId} | fromDate: ${fromDate} | toDate: ${toDate} | includeTransfers: ${includeTransfers}`); */
  const { accountToIsNotExcluded, accountFromIsNotExcluded } = await buildExcludedAccountsSqlFilter(
    dbClient,
    userId
  );

  if (includeTransfers) {
    return dbClient.$queryRaw`SELECT sum(if(type = 'I' OR
                                                (type = 'T' AND ${accountToIsNotExcluded}),
                                                amount,
                                                0)) as 'entity_balance_credit',
                                         sum(if(type = 'E' OR
                                                (type = 'T' AND ${accountFromIsNotExcluded}),
                                                amount,
                                                0)) as 'entity_balance_debit'
                                  FROM transactions
                                  WHERE date_timestamp between ${fromDate} AND ${toDate}
                                    AND entities_entity_id = ${entityId}
                                    AND ${notMarketChangeSql()}
                                    ${yearlyTransactionOwnershipFilter(userId)}`;
  }

  return dbClient.$queryRaw`SELECT sum(if(type = 'I', amount, 0)) as 'entity_balance_credit',
                                   sum(if(type = 'E', amount, 0)) as 'entity_balance_debit'
                            FROM transactions
                            WHERE date_timestamp between ${fromDate} AND ${toDate}
                              AND entities_entity_id = ${entityId}
                              AND ${notMarketChangeSql()}
                              ${yearlyTransactionOwnershipFilter(userId)}`;
};

export interface CalculatedEntityAmounts {
  entity_balance_credit: number;
  entity_balance_debit: number;
}

const getAmountForEntityInMonth = async (
  entityId: bigint,
  month: number,
  year: number,
  includeTransfers = true,
  dbClient = prisma,
  userId?: bigint
): Promise<CalculatedEntityAmounts> => {
  const nextMonth = month < 12 ? month + 1 : 1;
  const nextMonthsYear = month < 12 ? year : year + 1;
  // The month ends one second before the next month starts
  const maxDate =
    DateTimeUtils.getUnixTimestampFromDate(new Date(nextMonthsYear, nextMonth - 1, 1)) - 1;
  const minDate = DateTimeUtils.getUnixTimestampFromDate(new Date(year, month - 1, 1));
  /* Logger.addLog(`cat id: ${categoryId} | month: ${month} | year: ${year} | minDate: ${minDate} | maxDate: ${maxDate}`); */
  const amounts = await getAmountForEntityInPeriod(
    entityId,
    minDate,
    maxDate,
    includeTransfers,
    dbClient,
    userId
  );
  return amounts[0];
};

const getAmountForEntityInYear = async (
  userId: bigint,
  entityId: bigint,
  year: number,
  includeTransfers = true,
  dbClient = prisma
): Promise<CalculatedEntityAmounts> => {
  const maxDate = DateTimeUtils.getUnixTimestampFromDate(new Date(year, 11, 31, 23, 59, 59));
  const minDate = DateTimeUtils.getUnixTimestampFromDate(new Date(year, 0, 1));

  /* Logger.addLog(`cat id: ${categoryId} | month: ${month} | year: ${year} | minDate: ${minDate} | maxDate: ${maxDate}`); */
  const amounts = await getAmountForEntityInPeriod(
    entityId,
    minDate,
    maxDate,
    includeTransfers,
    dbClient,
    userId
  );
  return amounts[0];
};

export default {
  getAllEntitiesForUser,
  createEntity,
  deleteEntity,
  updateEntity,
  getCountOfUserEntities,
  getAmountForEntityInMonth,
  getAmountForEntityInYear,
};
