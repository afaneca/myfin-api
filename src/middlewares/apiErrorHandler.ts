import type { NextFunction, Request, Response } from 'express';
import APIError, { CommonApiErrorCode } from '../errorHandling/apiError.js';
import Logger from '../utils/Logger.js';

// eslint-disable-next-line no-unused-vars
export function apiErrorHandler(
  err: { message: string; code: string; type: string } | undefined,
  req: Request,
  res: Response,
  next: NextFunction
) {
  const isLoginRequest = req.method === 'POST' && /^\/auth\/?$/i.test(req.path);
  if (isLoginRequest) {
    Logger.addStringifiedLog({
      event: 'login_failed',
      sessionType: req.get('mobile') === 'true' ? 'mobile' : 'web',
    });
  }

  const errorMessage = err.message ? err.message : 'Something went wrong.';

  if (err instanceof APIError) {
    res.status(err.code).json({
      message: errorMessage,
      rationale: err.rationale,
    });
    return;
  }
  if (!isLoginRequest) Logger.addStringifiedLog(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ rationale: CommonApiErrorCode.RequestPayloadTooLarge });
  }

  res.status(500).json({
    message: errorMessage,
  });
}
