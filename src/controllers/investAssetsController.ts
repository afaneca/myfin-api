import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import InvestAssetService from '../services/investAssetService.js';
import MarketValuationService from '../services/marketValuationService.js';
import Logger from '../utils/Logger.js';
import CommonsController from './commonsController.js';

const getAllAssetsForUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await InvestAssetService.getAllAssetsForUser(sessionData.userId);
    res.json(await MarketValuationService.withPriceWarnings(data));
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
  valuation_mode: joi.string().valid('manual', 'cash', 'price').optional().default('manual'),
  price_symbol: joi.string().trim().max(32).optional().allow(null, ''),
});

/**
 * For an asset that follows a market price: checks the symbol and returns the columns to save.
 * Nothing for other modes, so saving a manual or cash-like asset never calls the provider.
 */
const getPriceLinkData = async (
  userId: bigint,
  input: { valuation_mode?: string; price_symbol?: string | null; type: string },
  previous: { price_symbol?: string | null; price_linked_at?: bigint | null } | null
) => {
  if (input.valuation_mode !== 'price') return {};
  const symbol = input.price_symbol || previous?.price_symbol;
  if (!symbol) {
    throw APIError.badRequest('Pick a market symbol for this asset.', 'symbol_required');
  }
  const quote = await MarketValuationService.validateLink(userId, symbol, input.type);
  return MarketValuationService.getLinkData(quote, previous);
};

const createAsset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { price_symbol: _symbol, ...input } = await createAssetSchema.validateAsync(req.body);
    const priceData = await getPriceLinkData(
      sessionData.userId,
      { ...input, price_symbol: _symbol },
      null
    );
    const created = await InvestAssetService.createAsset(sessionData.userId, {
      ...input,
      ...priceData,
    });
    if (input.valuation_mode === 'price') {
      await MarketValuationService.afterLink(created.asset_id);
    }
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
  valuation_mode: joi.string().valid('manual', 'cash', 'price').optional(),
  price_symbol: joi.string().trim().max(32).optional().allow(null, ''),
});

const updateAsset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { price_symbol: symbol, ...input } = await updateAssetSchema.validateAsync(req.body);
    const assetId = BigInt(req.params.id as string);
    const previous = await InvestAssetService.getPriceLink(sessionData.userId, assetId);
    const priceData = await getPriceLinkData(
      sessionData.userId,
      { ...input, price_symbol: symbol },
      previous
    );
    await InvestAssetService.updateAsset(sessionData.userId, {
      assetId: assetId,
      ...input,
      ...priceData,
    });
    if (input.valuation_mode === 'price') {
      await MarketValuationService.afterLink(assetId);
    }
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
    const assetId = BigInt(req.params.id as string);
    const link = await InvestAssetService.getPriceLink(sessionData.userId, assetId);
    if (link.valuation_mode === 'price') {
      await MarketValuationService.useMarketValue(sessionData.userId, assetId, month, year);
    } else {
      await InvestAssetService.useCalculatedValue(sessionData.userId, assetId, month, year);
    }
    res.json('Calculated value restored.');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getMarketStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await CommonsController.checkAuthSessionValidity(req);
    res.json({ enabled: MarketValuationService.isEnabled(), provider: 'yahoo' });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const marketSearchSchema = joi.object({
  q: joi.string().trim().min(1).max(64).required(),
});

const searchMarketSymbols = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await CommonsController.checkAuthSessionValidity(req);
    const { q } = await marketSearchSchema.validateAsync({ q: req.query.q });
    res.json(await MarketValuationService.search(q));
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const marketQuoteSchema = joi.object({
  symbol: joi.string().trim().min(1).max(32).required(),
});

const getMarketQuote = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { symbol } = await marketQuoteSchema.validateAsync({ symbol: req.query.symbol });
    res.json(await MarketValuationService.getQuoteForUser(sessionData.userId, symbol));
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getMarketValuationPreview = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await cashValuationSchema.validateAsync(req.body ?? {});
    res.json(
      await MarketValuationService.getPreview(
        sessionData.userId,
        BigInt(req.params.id as string),
        input.replace_typed
      )
    );
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const applyMarketValuation = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await cashValuationSchema.validateAsync(req.body ?? {});
    res.json(
      await MarketValuationService.apply(
        sessionData.userId,
        BigInt(req.params.id as string),
        input.replace_typed
      )
    );
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const dismissMarketSplit = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    await MarketValuationService.dismissSplit(sessionData.userId, BigInt(req.params.id as string));
    res.json('Split warning dismissed.');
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
  getMarketStatus,
  searchMarketSymbols,
  getMarketQuote,
  getMarketValuationPreview,
  applyMarketValuation,
  dismissMarketSplit,
  getAssetStatsForUser,
  getAllAssetsSummaryForUser,
  recalculateAllAssetsForUser,
  deleteAsset,
};
