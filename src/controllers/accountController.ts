import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import APIError from '../errorHandling/apiError.js';
import AccountAssetValueService from '../services/accountAssetValueService.js';
import AccountService from '../services/accountService.js';
import Logger from '../utils/Logger.js';
import CommonsController from './commonsController.js';

// Optional so that clients which don't send them (older app versions) leave the links as they are
const assetLinkFields = {
  follows_asset_value: joi.boolean().optional(),
  asset_ids: joi.array().items(joi.number().integer().positive()).max(500).optional(),
};

const marketChangesName = (req: Request) =>
  req.i18n?.t ? req.i18n.t('accountAssetValue.marketChangesCategory') : 'Market changes';

// CREATE
const createAccountSchema = joi.object({
  name: joi.string().trim().required(),
  type: joi
    .string()
    .valid('CHEAC', 'SAVAC', 'INVAC', 'CREAC', 'OTHAC', 'WALLET', 'MEALAC')
    .trim()
    .required(),
  description: joi.string().allow('').default(''),
  status: joi.string().valid('Ativa', 'Inativa').trim().required(),
  exclude_from_budgets: joi.boolean().required(),
  current_balance: joi.number().required(),
  color_gradient: joi.string().trim().optional(),
  ...assetLinkFields,
});

const createAccount = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { follows_asset_value, asset_ids, ...account } =
      await createAccountSchema.validateAsync(req.body);
    await AccountAssetValueService.createAccount(
      sessionData.userId,
      account,
      { follows_asset_value, asset_ids },
      marketChangesName(req)
    );
    res.json('Account successfully created');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// READ
const accountPageSchema = joi
  .object({
    include_inactive: joi.boolean(),
    search_description: joi.boolean(),
    page: joi.number().integer().min(0).max(2147483647),
    page_size: joi.number().integer().min(1).max(100),
    search: joi.string().allow(''),
    types: joi
      .array()
      .items(joi.string().valid('CHEAC', 'SAVAC', 'INVAC', 'CREAC', 'OTHAC', 'WALLET', 'MEALAC'))
      .single()
      .max(7),
  })
  .unknown(true);

const getAllAccountsForUser = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const query = await accountPageSchema.validateAsync(req.query);
    if (query.page !== undefined || query.page_size !== undefined) {
      const page = await AccountService.getAccountPage(sessionData.userId, query);
      res.send({
        ...page,
        results: await AccountAssetValueService.addAssetValuesToAccounts(
          sessionData.userId,
          page.results
        ),
      });
      return;
    }
    const accsList = await AccountService.getAllAccountsForUserWithAmounts(
      sessionData.userId,
      false
    );
    res.send(await AccountAssetValueService.addAssetValuesToAccounts(sessionData.userId, accsList));
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// DELETE
const deleteAccountSchema = joi.object({
  account_id: joi.number().required(),
});

const deleteAccount = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const account = await deleteAccountSchema.validateAsync(req.body);
    const doesAccountBelongToUser = await AccountService.doesAccountBelongToUser(
      sessionData.userId,
      account.account_id
    );
    if (!doesAccountBelongToUser) {
      throw APIError.notAuthorized();
    }

    await AccountService.deleteAccount(sessionData.userId, account.account_id);
    res.json('Account successfully deleted!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// UPDATE
const updateAccountSchema = joi
  .object({
    account_id: joi.number().required(),
    new_name: joi.string().trim().required(),
    new_type: joi
      .string()
      .valid('CHEAC', 'SAVAC', 'INVAC', 'CREAC', 'OTHAC', 'WALLET', 'MEALAC')
      .trim()
      .required(),
    new_description: joi.string().allow('').default(''),
    new_status: joi.string().valid('Ativa', 'Inativa').trim().required(),
    exclude_from_budgets: joi.boolean().required(),
    color_gradient: joi.string().trim().optional(),
    ...assetLinkFields,
  })
  .unknown(true);

const updateAccount = async (req, res, next) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { follows_asset_value, asset_ids, ...account } =
      await updateAccountSchema.validateAsync(req.body);

    if (!(await AccountService.doesAccountBelongToUser(sessionData.userId, account.account_id))) {
      throw APIError.notAuthorized();
    }

    await AccountAssetValueService.updateAccount(
      sessionData.userId,
      account,
      { follows_asset_value, asset_ids },
      marketChangesName(req)
    );
    res.json('Account successfully updated');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getUserAccountsBalanceSnapshot = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await AccountService.getUserAccountsBalanceSnapshot(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const recalculateAllUserAccountsBalances = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    await AccountService.recalculateAllUserAccountsBalances(sessionData.userId);
    res.json('All balances successfully recalculated!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// ASSET VALUE
const accountIdParamsSchema = joi.object({
  id: joi.number().integer().positive().required(),
});

const getAccountAssetValue = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const params = await accountIdParamsSchema.validateAsync(req.params);
    res.json(
      await AccountAssetValueService.getAccountAssetValue(sessionData.userId, BigInt(params.id))
    );
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const updateToAssetValueSchema = joi.object({
  expected_difference: joi.number().invalid(0).required(),
  date_timestamp: joi.number().integer().positive().required(),
  description: joi.string().trim().max(500).required(),
});

const updateToAssetValue = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const params = await accountIdParamsSchema.validateAsync(req.params);
    const input = await updateToAssetValueSchema.validateAsync(req.body);
    const trx = await AccountAssetValueService.updateToAssetValue(
      sessionData.userId,
      BigInt(params.id),
      input,
      marketChangesName(req)
    );
    res.json({ transaction_id: trx.transaction_id });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const olderUpdatesQuerySchema = joi
  .object({
    category_id: joi.number().integer().positive().optional(),
    description: joi.string().trim().allow('').max(255).optional(),
  })
  .unknown(true);

const getOlderAssetValueUpdates = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const params = await accountIdParamsSchema.validateAsync(req.params);
    const query = await olderUpdatesQuerySchema.validateAsync(req.query);
    res.json(
      await AccountAssetValueService.getOlderUpdates(sessionData.userId, BigInt(params.id), {
        category_id: query.category_id,
        description: query.description,
      })
    );
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const moveOlderUpdatesSchema = joi.object({
  transaction_ids: joi.array().items(joi.number().integer().positive()).min(1).max(5000).required(),
});

const moveOlderAssetValueUpdates = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const params = await accountIdParamsSchema.validateAsync(req.params);
    const input = await moveOlderUpdatesSchema.validateAsync(req.body);
    res.json(
      await AccountAssetValueService.moveOlderUpdates(
        sessionData.userId,
        BigInt(params.id),
        input.transaction_ids,
        marketChangesName(req)
      )
    );
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

export default {
  createAccount,
  getAllAccountsForUser,
  deleteAccount,
  updateAccount,
  getUserAccountsBalanceSnapshot,
  recalculateAllUserAccountsBalances,
  getAccountAssetValue,
  updateToAssetValue,
  getOlderAssetValueUpdates,
  moveOlderAssetValueUpdates,
};
