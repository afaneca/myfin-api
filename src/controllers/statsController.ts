import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import APIError from '../errorHandling/apiError.js';
import StatsService from '../services/statsService.js';
import {
  compareYearAllocations,
  getAllocationTransactions,
} from '../services/yearAllocationService.js';
import Logger from '../utils/Logger.js';
import CommonsController from './commonsController.js';

const expensesIncomeDistributionforMonthSchema = joi
  .object({
    month: joi.number().required(),
    year: joi.number().required(),
  })
  .unknown(true);
const getExpensesIncomeDistributionForMonth = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await expensesIncomeDistributionforMonthSchema.validateAsync(req.query);
    const data = await StatsService.getExpensesIncomeDistributionForMonth(
      sessionData.userId,
      input.month,
      input.year
    );
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getUserCounterStats = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await StatsService.getUserCounterStats(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getMonthlyPatrimonyProjections = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await StatsService.getMonthlyPatrimonyProjections(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getCategoryExpensesEvoSchema = joi
  .object({
    cat_id: joi.number(),
    ent_id: joi.number(),
    tag_id: joi.number(),
  })
  .xor('cat_id', 'ent_id', 'tag_id')
  .unknown(true);

const getCategoryEntityTagExpensesEvolution = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await getCategoryExpensesEvoSchema.validateAsync(req.query);
    let data = undefined;
    if (input.cat_id) {
      data = await StatsService.getCategoryExpensesEvolution(sessionData.userId, input.cat_id);
    } else if (input.ent_id) {
      data = await StatsService.getEntityExpensesEvolution(sessionData.userId, input.ent_id);
    } else {
      data = await StatsService.getTagExpensesEvolution(sessionData.userId, input.tag_id);
    }
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getCategoryIncomeEvoSchema = joi
  .object({
    cat_id: joi.number(),
    ent_id: joi.number(),
    tag_id: joi.number(),
  })
  .xor('cat_id', 'ent_id', 'tag_id')
  .unknown(true);

const getCategoryEntityTagIncomeEvolution = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await getCategoryIncomeEvoSchema.validateAsync(req.query);
    let data;
    if (input.cat_id) {
      data = await StatsService.getCategoryIncomeEvolution(sessionData.userId, input.cat_id);
    } else if (input.ent_id) {
      data = await StatsService.getEntityIncomeEvolution(sessionData.userId, input.ent_id);
    } else {
      data = await StatsService.getTagIncomeEvolution(sessionData.userId, input.tag_id);
    }
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getYearByYearIncomeExpenseDistributionSchema = joi
  .object({
    year: joi.number().integer().min(1000).max(9999).required(),
  })
  .unknown(true);

const getYearByYearIncomeExpenseDistribution = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await getYearByYearIncomeExpenseDistributionSchema.validateAsync(req.query);
    const data = await StatsService.getYearByYearIncomeExpenseDistribution(
      sessionData.userId,
      input.year
    );
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getYearAllocationSummary = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const session = await CommonsController.checkAuthSessionValidity(req);
    const data = await compareYearAllocations(session.userId);
    res.json(data);
  } catch (err) {
    next(err || APIError.internalServerError());
  }
};

const getYearAllocationTransactionsSchema = joi
  .object({
    year: joi.number().integer().min(1000).max(9999).required(),
    kind: joi.string().valid('income', 'spending', 'savings', 'investments').required(),
    id: joi.number().integer().min(0),
    direction: joi.string().valid('all', 'deposits', 'withdrawals').default('all'),
    page: joi.number().integer().min(0).max(10000000).default(0),
    page_size: joi.number().integer().min(1).max(100).default(10),
  })
  .unknown(true);

const getYearAllocationTransactions = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const session = await CommonsController.checkAuthSessionValidity(req);
    const input = await getYearAllocationTransactionsSchema.validateAsync(req.query);
    const data = await getAllocationTransactions(session.userId, input);
    res.json(data);
  } catch (err) {
    next(err || APIError.internalServerError());
  }
};

const getMonthByMonthDataSchema = joi
  .object({
    limit: joi.number().required(),
  })
  .unknown(true);

const getMonthByMonthData = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await getMonthByMonthDataSchema.validateAsync(req.query);
    const data = await StatsService.getMonthByMonthData(sessionData.userId, input.limit);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

export default {
  getYearAllocationSummary,
  getYearAllocationTransactions,
  getExpensesIncomeDistributionForMonth,
  getUserCounterStats,
  getMonthlyPatrimonyProjections,
  getCategoryEntityTagExpensesEvolution,
  getCategoryEntityTagIncomeEvolution,
  getYearByYearIncomeExpenseDistribution,
  getMonthByMonthData,
};
