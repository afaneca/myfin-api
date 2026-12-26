import { prisma } from '../config/prisma.js';
import APIError from '../errorHandling/apiError.js';
import { generateUuid } from './CryptoUtils.js';
import DateTimeUtils from './DateTimeUtils.js';
import Logger from './Logger.js';

const User = prisma.users;

const getNewTrustLimit = (mobile: boolean) => {
  const renewTimeInSeconds = mobile ? 30 * 24 * 60 * 60 /* 30 days */ : 30 * 60; /* 30 minutes */
  return DateTimeUtils.getCurrentUnixTimestamp() + renewTimeInSeconds;
};

/**
 * Increments the user's trustlimit value to allow for an extension of its valid session time
 * @param username
 * @param mobile
 */
const extendUserSession = async (username: string, mobile = false) => {
  const trustlimit = getNewTrustLimit(mobile);
  await User.update({
    where: { username },
    data: mobile ? { trustlimit_mobile: trustlimit } : { trustlimit },
  });
};

/**
 * Finds the user whose session key for the given session type matches the key sent.
 * Mobile requests only match sessionkey_mobile and web requests only match sessionkey.
 */
const findUserBySessionKey = async (username: string, key: string, mobile: boolean) => {
  if (!username || !key) return null;
  const whereCondition = mobile
    ? { username, sessionkey_mobile: key }
    : { username, sessionkey: key };

  return User.findUnique({
    where: whereCondition,
  }).catch(() => null);
};

const checkIfTrustLimitHasExpired = (trustlimit: number) => {
  const currentUnixTime = DateTimeUtils.getCurrentUnixTimestamp();
  return currentUnixTime >= trustlimit;
};

const generateNewSessionKeyForUser = async (username: string, mobile = false) => {
  const sessionkey = generateUuid();
  const trustlimit = getNewTrustLimit(mobile);
  await User.update({
    where: { username },
    data: mobile
      ? { sessionkey_mobile: sessionkey, trustlimit_mobile: trustlimit }
      : { sessionkey, trustlimit },
  });
  return { sessionkey, trustlimit };
};

/**
 * Signs the user out of both web and mobile sessions.
 */
const endAllSessionsForUser = async (userId: bigint, dbClient = prisma) => {
  await dbClient.users.update({
    where: { user_id: userId },
    data: { sessionkey: null, sessionkey_mobile: null, trustlimit: 0, trustlimit_mobile: 0 },
  });
};

const checkIfSessionKeyIsValid = async (
  key: string,
  username: string,
  renewTrustLimit = true,
  mobile = false
) => {
  const userData = await findUserBySessionKey(username, key, mobile);
  if (userData) {
    // User exists, check if trustlimit has expired
    if (checkIfTrustLimitHasExpired(mobile ? userData.trustlimit_mobile : userData.trustlimit)) {
      throw APIError.notAuthorized('Session is not valid.');
    }
    if (renewTrustLimit) {
      void extendUserSession(username, mobile).catch(() => {
        Logger.addLog('Could not renew session expiry.', true);
      });
    }
    return true;
  }
  Logger.addLog('USER AND/OR SESSION NOT FOUND');
  throw APIError.notAuthorized();
};

export default { checkIfSessionKeyIsValid, generateNewSessionKeyForUser, endAllSessionsForUser };
