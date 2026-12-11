import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import AccountService from '../services/accountService.js';
import CategoryService from '../services/categoryService.js';
import EntityService from '../services/entityService.js';
import TransactionImportService from '../services/transactionImportService.js';
import TransactionService from '../services/transactionService.js';
import Logger from '../utils/Logger.js';
import ConvertUtils from '../utils/convertUtils.js';
import CommonsController from './commonsController.js';

// READ
const getAllTrxForUserSchema = joi
  .object({
    trx_limit: joi.number().default(300).min(1).max(300),
  })
  .unknown(true);

const getTransactionsForUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const trx = await getAllTrxForUserSchema.validateAsync(req.query);

    const trxList = await TransactionService.getTransactionsForUser(
      sessionData.userId,
      trx.trx_limit
    );
    res.send(trxList);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getFilteredTrxByPageSchema = joi
  .object({
    page_size: joi.number().default(MYFIN.DEFAULT_TRANSACTIONS_FETCH_LIMIT).min(1).max(300),
    query: joi.string().empty('').default(''),
    month: joi
      .number()
      .integer()
      .min(1)
      .max(12)
      .description('Budget month (1-12); provide together with year.'),
    year: joi
      .number()
      .integer()
      .min(1000)
      .max(9999)
      .description('Budget year; provide together with month.'),
  })
  .unknown(true);

const getFilteredTrxByPage = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const trx = await getFilteredTrxByPageSchema.validateAsync(req.query);
    if ((trx.month === undefined) !== (trx.year === undefined)) {
      throw APIError.badRequest('month and year must be provided together');
    }
    const trxList = await TransactionService.getFilteredTransactionsByForUser(
      sessionData.userId,
      req.params.page,
      trx.page_size,
      trx.query,
      trx.month,
      trx.year
    );
    res.send(trxList);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// CREATE
const createTransactionStep0 = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await TransactionService.createTransactionStep0(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const createTransactionSchema = joi.object({
  amount: joi.number().required(),
  type: joi.string().trim().required(),
  description: joi.string().trim().allow('').default(''),
  entity_id: joi.number().empty(''),
  account_from_id: joi.number().empty(''),
  account_to_id: joi.number().empty(''),
  category_id: joi.number().empty(''),
  date_timestamp: joi.number().required(),
  is_essential: joi.boolean().required(),
  tags: joi.any().default('[]').optional(), // ex: ["tag 1","tag 2",<_new_or_existing_tag_name>]
});

const createTransaction = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const trx = await createTransactionSchema.validateAsync(req.body);
    const added = await TransactionService.createTransaction(sessionData.userId, {
      ...trx,
      tags: JSON.parse(trx.tags),
    });
    // For in-process callers (MCP tools); not part of the HTTP response
    res.locals.createdId = added.transaction_id;
    res.json(`Transaction successfully created`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// UPDATE
const updateTransactionSchema = joi.object({
  new_amount: joi.number().required(),
  new_type: joi.string().trim().required(),
  new_description: joi.string().trim().allow('').default(''),
  new_entity_id: joi.number().empty(''),
  new_account_from_id: joi.number().empty(''),
  new_account_to_id: joi.number().empty(''),
  new_category_id: joi.number().empty(''),
  new_date_timestamp: joi.number().required(),
  new_is_essential: joi.boolean().required(),
  transaction_id: joi.number().required(),
  tags: joi.any().default('[]').optional(), // ex: ["tag 1","tag 2",<_new_or_existing_tag_name>]
  /* SPLIT TRX */
  is_split: joi.boolean().default(false),
  split_amount: joi.number().empty('').optional(),
  split_category: joi.number().empty('').optional(),
  split_entity: joi.number().empty('').optional(),
  split_type: joi.string().trim().empty('').optional(),
  split_account_from: joi.number().empty('').optional(),
  split_account_to: joi.number().empty('').optional(),
  split_description: joi.string().empty('').trim().optional(),
  split_is_essential: joi.boolean().empty('').default(false).optional(),
  split_tags: joi.any().default('[]').optional(), // ex: ["tag 1","tag 2",<_new_or_existing_tag_name>]
});

const updateTransaction = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const trx = await updateTransactionSchema.validateAsync(req.body);
    await TransactionService.updateTransaction(sessionData.userId, {
      ...trx,
      tags: JSON.parse(trx.tags),
      split_tags: JSON.parse(trx.split_tags),
    });
    res.json(`Transaction successfully updated`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// DELETE
const deleteTransactionSchema = joi.object({
  transaction_id: joi.number().required(),
});

const deleteTransaction = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const trx = await deleteTransactionSchema.validateAsync(req.body);
    await TransactionService.deleteTransaction(sessionData.userId, trx.transaction_id);
    res.json(`Transaction successfully deleted`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const transactionsForUserInCategoryAndInMonthSchema = joi
  .object({
    month: joi.number().required(),
    year: joi.number().required(),
    cat_id: joi.number().required(),
    type: joi
      .string()
      .allow(MYFIN.TRX_TYPES.EXPENSE, MYFIN.TRX_TYPES.INCOME, MYFIN.TRX_TYPES.TRANSFER),
  })
  .unknown(true);
const getAllTransactionsForUserInCategoryAndInMonth = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await transactionsForUserInCategoryAndInMonthSchema.validateAsync(req.query);
    const data = await TransactionService.getAllTransactionsForUserInCategoryAndInMonth(
      sessionData.userId,
      input.month,
      input.year,
      input.cat_id,
      input.type
    );
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const autoCategorizeTransactionSchema = joi.object({
  description: joi.string().required(),
  amount: joi.number().required(),
  type: joi
    .string()
    .allow(MYFIN.TRX_TYPES.EXPENSE, MYFIN.TRX_TYPES.INCOME, MYFIN.TRX_TYPES.TRANSFER),
  account_from_id: joi.number().required(),
  account_to_id: joi.number().required(),
});
const autoCategorizeTransaction = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await autoCategorizeTransactionSchema.validateAsync(req.body);
    const data = await TransactionService.autoCategorizeTransaction(
      sessionData.userId,
      input.description,
      input.amount,
      input.type,
      input.account_from_id,
      input.account_to_id
    );
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const importTransactionsStep0 = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await AccountService.getAllAccountsForUserWithAmounts(sessionData.userId, true);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const importTrxStep1Schema = joi.object({
  account_id: joi.number().required(),
  trx_list: joi.any(),
});

const importTransactionsStep1 = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await importTrxStep1Schema.validateAsync(req.body);

    if (!(await AccountService.doesAccountBelongToUser(sessionData.userId, input.account_id))) {
      throw APIError.notAuthorized();
    }

    const [fillData, categories, entities, accounts] = await Promise.all([
      TransactionService.autoCategorizeTransactionList(
        sessionData.userId,
        input.account_id,
        JSON.parse(input.trx_list)
      ),
      CategoryService.getAllCategoriesForUser(sessionData.userId, {
        category_id: true,
        name: true,
      }),
      EntityService.getAllEntitiesForUser(sessionData.userId, { entity_id: true, name: true }),
      AccountService.getAccountsForUser(sessionData.userId, {
        account_id: true,
        name: true,
        current_balance: true,
      }),
    ]);

    const duplicates = await TransactionImportService.findLikelyDuplicates(
      sessionData.userId,
      input.account_id,
      fillData.map((fill, index) => ({
        row: index,
        dateTimestamp: Number(fill.date),
        amount: Number(fill.amount),
        description: fill.description ?? '',
        accountFromId: fill.selectedAccountFromID ? Number(fill.selectedAccountFromID) : null,
        accountToId: fill.selectedAccountToID ? Number(fill.selectedAccountToID) : null,
      }))
    );

    res.json({
      // possibleDuplicate: an existing transaction, or the index of an earlier row, it may repeat
      fillData: fillData.map((fill, index) => {
        const duplicate = duplicates.get(index);
        return {
          ...fill,
          possibleDuplicate:
            duplicate?.kind === 'existing'
              ? {
                  transaction_id: duplicate.trx.transactionId,
                  date_timestamp: duplicate.trx.dateTimestamp,
                  amount: duplicate.trx.amount,
                  description: duplicate.trx.description,
                }
              : duplicate?.kind === 'earlier_row'
                ? { same_as_index: duplicate.row }
                : null,
        };
      }),
      categories,
      entities,
      accounts: accounts.map((acc) => ({
        account_id: acc.account_id,
        name: acc.name,
        balance: ConvertUtils.convertBigIntegerToFloat(acc.current_balance),
      })),
    });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const importTrxStep2Schema = joi.object({
  trx_list: joi.any(),
});

const importTransactionsStep2 = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await importTrxStep2Schema.validateAsync(req.body);

    const createdIds = await TransactionService.createTransactionsInBulk(
      sessionData.userId,
      JSON.parse(input.trx_list)
    );
    res.json(`${createdIds.length} transactions successfully imported!`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

export default {
  getTransactionsForUser,
  getFilteredTrxByPage,
  createTransactionStep0,
  createTransaction,
  deleteTransaction,
  updateTransaction,
  getAllTransactionsForUserInCategoryAndInMonth,
  autoCategorizeTransaction,
  importTransactionsStep0,
  importTransactionsStep1,
  importTransactionsStep2,
};
