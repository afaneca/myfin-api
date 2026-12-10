import type { NextFunction, Request, Response } from 'express';
import { buildInfo, displayVersion } from '../config/buildInfo.js';

const apiVersion = displayVersion(buildInfo);

export function headerInjector(req: Request, res: Response, next: NextFunction) {
  res.setHeader('Api-Version', apiVersion);
  res.setHeader('Access-Control-Expose-Headers', 'Api-Version');
  next();
}
