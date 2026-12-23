import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import InvestAssetService from '../services/investAssetService.js';
import Logger from '../utils/Logger.js';
import CommonsController from './commonsController.js';

const getAllAssetsForUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await InvestAssetService.getAllAssetsForUser(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const createAssetSchema = joi.object({
  name: joi.string().required(),
  type: joi
    .string()
    .allow(MYFIN.TRX_TYPES.EXPENSE, MYFIN.TRX_TYPES.INCOME, MYFIN.TRX_TYPES.TRANSFER)
    .required(),
  ticker: joi.string().required(),
  broker: joi.string().required(),
  valuation_mode: joi.string().valid('manual', 'cash').optional().default('manual'),
});

const createAsset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await createAssetSchema.validateAsync(req.body);
    await InvestAssetService.createAsset(sessionData.userId, input);
    res.json('New account added!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const updateAssetSchema = joi.object({
  name: joi.string().required(),
  type: joi
    .string()
    .allow(MYFIN.TRX_TYPES.EXPENSE, MYFIN.TRX_TYPES.INCOME, MYFIN.TRX_TYPES.TRANSFER)
    .required(),
  ticker: joi.string().optional().default(''),
  broker: joi.string().optional().default(''),
  valuation_mode: joi.string().valid('manual', 'cash').optional(),
});

const updateAsset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await updateAssetSchema.validateAsync(req.body);
    const assetId = req.params.id;
    await InvestAssetService.updateAsset(sessionData.userId, {
      assetId: assetId,
      ...input,
    });
    res.json('Account updated!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const updateCurrentAssetValueSchema = joi.object({
  new_value: joi.number().required(),
  month: joi.number().optional(),
  year: joi.number().optional(),
});

const updateCurrentAssetValue = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await updateCurrentAssetValueSchema.validateAsync(req.body);
    const assetId = req.params.id as string;
    await InvestAssetService.updateCurrentAssetValue(
      sessionData.userId,
      BigInt(assetId),
      input.new_value,
      input.month,
      input.year
    );
    res.json(`Asset value successfully updated!  - ${assetId} - ${input.new_value}`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const deleteAssetValueSnapshotSchema = joi.object({
  month: joi.number().integer().min(1).max(12).required(),
  year: joi.number().integer().min(1970).required(),
});

const deleteAssetValueSnapshot = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { month, year } = await deleteAssetValueSnapshotSchema.validateAsync({
      month: req.params.month,
      year: req.params.year,
    });
    const assetId = BigInt(req.params.id as string);

    await InvestAssetService.deleteAssetValueSnapshot(sessionData.userId, assetId, month, year);
    res.json('Asset value snapshot successfully deleted!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const cashValuationSchema = joi.object({
  replace_typed: joi.boolean().optional().default(false),
});

const getCashValuationPreview = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await cashValuationSchema.validateAsync(req.body ?? {});
    const data = await InvestAssetService.getCashValuationPreview(
      sessionData.userId,
      BigInt(req.params.id as string),
      input.replace_typed
    );
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const applyCashValuation = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await cashValuationSchema.validateAsync(req.body ?? {});
    const data = await InvestAssetService.applyCashValuation(
      sessionData.userId,
      BigInt(req.params.id as string),
      input.replace_typed
    );
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const useCalculatedValue = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { month, year } = await deleteAssetValueSnapshotSchema.validateAsync({
      month: req.params.month,
      year: req.params.year,
    });
    await InvestAssetService.useCalculatedValue(
      sessionData.userId,
      BigInt(req.params.id as string),
      month,
      year
    );
    res.json('Calculated value restored.');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getAssetStatsForUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await InvestAssetService.getAssetStatsForUser(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const recalculateAllAssetsForUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await InvestAssetService.recalculateAllAssetsForUser(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getAllAssetsSummaryForUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await InvestAssetService.getAllAssetsSummaryForUser(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const deleteAsset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const assetId = req.params.id as string;

    await InvestAssetService.deleteAsset(sessionData.userId, BigInt(assetId));
    res.json('Asset successfully deleted!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

export default {
  getAllAssetsForUser,
  createAsset,
  updateAsset,
  updateCurrentAssetValue,
  deleteAssetValueSnapshot,
  getCashValuationPreview,
  applyCashValuation,
  useCalculatedValue,
  getAssetStatsForUser,
  getAllAssetsSummaryForUser,
  recalculateAllAssetsForUser,
  deleteAsset,
};
