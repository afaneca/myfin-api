import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import { MYFIN } from '../consts.js';
import APIError from '../errorHandling/apiError.js';
import UserService from '../services/userService.js';
import Logger from '../utils/Logger.js';
import { BackupData } from '../utils/backupManager.js';
import CommonsController from './commonsController.js';

// CREATE
const createUserSchema = joi.object({
  username: joi.string().trim().required(),
  password: joi.string().trim().required(),
  email: joi.string().email().required(),
});
const createOne = async (req, res, next) => {
  try {
    if (process.env.ENABLE_USER_SIGNUP !== 'true') {
      throw APIError.notAuthorized('Sign ups are disabled!');
    }
    const user = await createUserSchema.validateAsync(req.body);
    await UserService.createUser(user).then((data) => {
      res.json(`User successfully created`);
    });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// AUTH
const attemptLoginSchema = joi.object({
  username: joi.string().trim().required(),
  password: joi.string().trim().required(),
});
const attemptLogin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const mobile = req.get('mobile') === 'true';
    const userData = await attemptLoginSchema.validateAsync(req.body);
    const sessionData = await UserService.attemptLogin(userData.username, userData.password, mobile);
    Logger.addStringifiedLog({ event: 'login_succeeded', sessionType: mobile ? 'mobile' : 'web' });
    res.json(sessionData);
  } catch (err) {
    next(err || APIError.internalServerError());
  }
};

const checkSessionValidity = async (req, res, next) => {
  try {
    await CommonsController.checkAuthSessionValidity(req);
    res.send('1');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const changeUserPasswordSchema = joi
  .object({
    current_password: joi.string().trim().required(),
    new_password: joi.string().trim().required(),
  })
  .unknown(true);
const changeUserPassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await changeUserPasswordSchema.validateAsync(req.body);
    await UserService.changeUserPassword(
      sessionData.userId,
      input.current_password,
      input.new_password
    );

    res.json('User password changed with success.');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getUserCategoriesEntitiesTags = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await UserService.getUserCategoriesEntitiesTags(sessionData.userId);
    res.json(data);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const autoPopulateDemoData = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    await UserService.autoPopulateDemoData(sessionData.userId);
    res.json(`Demo data successfully populated.`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const sendOtpForRecoverySchema = joi.object({
  username: joi.string().trim().required(),
});
const sendOtpForRecovery = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userData = await sendOtpForRecoverySchema.validateAsync(req.body);
    await UserService.sendOtpForRecovery(userData.username, req.i18n.t);
    res.json(`Check your email.`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const setNewPasswordSchema = joi.object({
  username: joi.string().trim().required(),
  otp: joi.string().required(),
  new_password1: joi.string().trim().required(),
  new_password2: joi.string().trim().required(),
});
const setNewPassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userData = await setNewPasswordSchema.validateAsync(req.body);
    if (userData.new_password1 !== userData.new_password2) {
      throw APIError.notAcceptable('Passwords do NOT match!');
    }
    await UserService.setNewPassword(userData.username, userData.otp, userData.new_password1);
    res.json(`Password was successfully updated`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const changeCurrencySchema = joi.object({
  currency: joi
    .string()
    .trim()
    .valid(...Object.values(MYFIN.CURRENCIES).map((currency) => currency.code))
    .required(),
});
const changeCurrency = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const userData = await changeCurrencySchema.validateAsync(req.body);

    await UserService.changeCurrency(sessionData.userId, userData.currency);
    res.json(`Currency was successfully updated`);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const setAnnualPlanningSchema = joi.object({
  enabled: joi.boolean().required(),
});
const setAnnualPlanning = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await setAnnualPlanningSchema.validateAsync(req.body);
    await UserService.setAnnualPlanningEnabled(sessionData.userId, input.enabled);
    res.json({ annual_planning_enabled: input.enabled });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const updateAnnouncementSettingsSchema = joi
  .object({
    // Stored as a signed 32-bit integer
    last_seen_announcement_id: joi.number().integer().min(0).max(2147483647),
    show_announcements_on_login: joi.boolean(),
  })
  .or('last_seen_announcement_id', 'show_announcements_on_login');
const updateAnnouncementSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await updateAnnouncementSettingsSchema.validateAsync(req.body);
    const settings = await UserService.updateAnnouncementSettings(sessionData.userId, input);
    res.json({
      last_seen_announcement_id: settings.last_seen_announcement_id,
      show_announcements_on_login: settings.show_announcements_on_login,
    });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const backupUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const backupData = await UserService.backupUser(sessionData.userId);
    res.json(backupData);
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const restoreUserSchema = joi.object({
  apiVersion: joi.string().required(),
  accounts: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  balances_snapshot: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  budgets: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  budgets_has_categories: joi
    .array()
    .items(joi.object().pattern(joi.string(), joi.any()))
    .optional(),
  budget_category_items: joi.array().items(joi.object().pattern(joi.string(), joi.any())).optional(),
  annual_plan_years: joi.array().items(joi.object().pattern(joi.string(), joi.any())).optional(),
  category_annual_plans: joi
    .array()
    .items(joi.object().pattern(joi.string(), joi.any()))
    .optional(),
  category_surplus_routes: joi
    .array()
    .items(joi.object().pattern(joi.string(), joi.any()))
    .optional(),
  annual_plan_moves: joi.array().items(joi.object().pattern(joi.string(), joi.any())).optional(),
  categories: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  entities: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  tags: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  invest_asset_evo_snapshot: joi
    .array()
    .items(joi.object().pattern(joi.string(), joi.any()))
    .required(),
  invest_assets: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  // Only in older backups, and ignored
  invest_desired_allocations: joi
    .array()
    .items(joi.object().pattern(joi.string(), joi.any()))
    .optional(),
  invest_transactions: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  rules: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  goals: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  goal_has_accounts: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  transactions: joi.array().items(joi.object().pattern(joi.string(), joi.any())).required(),
  transaction_has_tags: joi
    .array()
    .items(
      joi.object({
        transactions_transaction_id: joi.number().integer().positive().strict().required(),
        tags_tag_id: joi.number().integer().positive().strict().required(),
      })
    )
    .optional(),
});

export enum RestoreUserErrorCodes {
  IncompatibleVersions = 'INCOMPATIBLE_VERSIONS',
  MalformedBackup = 'MALFORMED_BACKUP',
}

const restoreUser = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const data = await restoreUserSchema.validateAsync(req.body);

    await UserService.restoreUser(sessionData.userId, data);
    res.json('Restoration was successful!');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

export default {
  createOne,
  attemptLogin,
  checkSessionValidity,
  changeUserPassword,
  getUserCategoriesAndEntities: getUserCategoriesEntitiesTags,
  autoPopulateDemoData,
  sendOtpForRecovery,
  setNewPassword,
  changeCurrency,
  setAnnualPlanning,
  updateAnnouncementSettings,
  backupUser,
  restoreUser,
};
