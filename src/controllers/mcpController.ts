import type { NextFunction, Request, Response } from 'express';
import joi from 'joi';
import APIError from '../errorHandling/apiError.js';
import { getMcpServerStatus as getMcpServerStatusFromConfig } from '../mcp/config.js';
import McpAuthService, { MCP_ACCESS_MODES, OAuthFlowError } from '../services/mcpAuthService.js';
import Logger from '../utils/Logger.js';
import CommonsController from './commonsController.js';

/*
 * Session-authenticated endpoints for the web app's Profile > MCP section and the OAuth approval
 * page. MCP tokens can't call these: they are only accepted on /mcp.
 */

const toApiError = (err: unknown) =>
  err instanceof OAuthFlowError ? APIError.badRequest(err.message, err.error) : err;

/** Always registered, so the web app can tell "turned off" from "not set up yet". */
const getMcpServerStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await CommonsController.checkAuthSessionValidity(req);
    res.json({ status: getMcpServerStatusFromConfig() });
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const getMcpSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    res.json(await McpAuthService.getMcpStatus(sessionData.userId));
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const setMcpEnabledSchema = joi.object({
  enabled: joi.boolean().required(),
});

const setMcpEnabled = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await setMcpEnabledSchema.validateAsync(req.body);
    await McpAuthService.setMcpEnabled(sessionData.userId, input.enabled);
    res.json(await McpAuthService.getMcpStatus(sessionData.userId));
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const grantIdParamsSchema = joi.object({
  id: joi.number().integer().positive().required(),
});

const updateGrantSchema = joi.object({
  access_mode: joi
    .string()
    .valid(...MCP_ACCESS_MODES)
    .required(),
});

const updateGrant = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const params = await grantIdParamsSchema.validateAsync(req.params);
    const input = await updateGrantSchema.validateAsync(req.body);
    await McpAuthService.setGrantAccessMode(
      sessionData.userId,
      BigInt(params.id),
      input.access_mode
    );
    res.json('Access updated.');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const revokeGrant = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const params = await grantIdParamsSchema.validateAsync(req.params);
    await McpAuthService.revokeGrant(sessionData.userId, BigInt(params.id));
    res.json('Access revoked.');
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

const createTokenSchema = joi.object({
  name: joi.string().trim().min(1).max(100).required(),
  access_mode: joi
    .string()
    .valid(...MCP_ACCESS_MODES)
    .default('read_only'),
});

const createToken = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const input = await createTokenSchema.validateAsync(req.body);
    res.json(
      await McpAuthService.createManualToken(sessionData.userId, input.name, input.access_mode)
    );
  } catch (err) {
    Logger.addLog(err);
    next(err || APIError.internalServerError());
  }
};

// OAuth approval (called by the web app's approval page with the original authorize parameters)
const authorizationParamsSchema = joi
  .object({
    response_type: joi.string().required(),
    client_id: joi.string().max(2048).required(),
    redirect_uri: joi.string().max(2048).required(),
    code_challenge: joi.string().max(128).required(),
    code_challenge_method: joi.string().required(),
    resource: joi.string().max(2048).required(),
    state: joi.string().max(2048).optional(),
    scope: joi.string().max(256).allow('').optional(),
  })
  .unknown(true);

const describeAuthorization = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await CommonsController.checkAuthSessionValidity(req);
    const params = await authorizationParamsSchema.validateAsync(req.body);
    res.json(await McpAuthService.describeAuthorizationRequest(params));
  } catch (err) {
    Logger.addLog(err);
    next(toApiError(err) || APIError.internalServerError());
  }
};

const approveAuthorizationSchema = authorizationParamsSchema.keys({
  allow_changes: joi.boolean().default(false),
});

const approveAuthorization = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sessionData = await CommonsController.checkAuthSessionValidity(req);
    const { allow_changes, ...params } = await approveAuthorizationSchema.validateAsync(req.body);
    res.json(await McpAuthService.approveAuthorization(sessionData.userId, params, allow_changes));
  } catch (err) {
    Logger.addLog(err);
    next(toApiError(err) || APIError.internalServerError());
  }
};

const denyAuthorization = async (req: Request, res: Response, next: NextFunction) => {
  try {
    await CommonsController.checkAuthSessionValidity(req);
    const params = await authorizationParamsSchema.validateAsync(req.body);
    res.json(await McpAuthService.denyAuthorization(params));
  } catch (err) {
    Logger.addLog(err);
    next(toApiError(err) || APIError.internalServerError());
  }
};

export default {
  getMcpServerStatus,
  getMcpSettings,
  setMcpEnabled,
  updateGrant,
  revokeGrant,
  createToken,
  describeAuthorization,
  approveAuthorization,
  denyAuthorization,
};
