import type { Request } from 'express';
import APIError from '../errorHandling/apiError.js';
import userService from '../services/userService.js';
import Logger from '../utils/Logger.js';
import { getInternalSession } from '../utils/internalSession.js';
import SessionManager from '../utils/sessionManager.js';

/**
 *
 * @param req
 * @param renewTrustLimit
 * @returns {Promise<{mobile: boolean, userId: number, key, username}>}
 */

const checkAuthSessionValidity = async (req: Request, renewTrustLimit = true) => {
  const internalSession = getInternalSession(req);
  if (internalSession) {
    return {
      sessionkey: null as string,
      username: internalSession.username,
      mobile: false,
      userId: internalSession.userId,
    };
  }

  const userCount = await userService.getUserCount();
  if (userCount == 0) throw APIError.notFound('No registered users were found.');

  const sessionkey: string = req.get('sessionkey');
  const username: string = req.get('authusername');
  const mobile: boolean = req.get('mobile') === 'true';

  // Throws when the session is not valid, also for a missing or unknown username
  await SessionManager.checkIfSessionKeyIsValid(sessionkey, username, renewTrustLimit, mobile);
  const userId: bigint = await userService.getUserIdFromUsername(username);
  return {
    sessionkey,
    username,
    mobile,
    userId,
  };
};

export default { checkAuthSessionValidity };
