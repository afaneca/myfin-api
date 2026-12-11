import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export type McpTokenType = 'access' | 'refresh' | 'manual' | 'code';

const TOKEN_PREFIXES: Record<McpTokenType, string> = {
  access: 'mfa_',
  refresh: 'mfr_',
  manual: 'mft_',
  code: 'mfc_',
};

/** A new opaque token: a type prefix followed by 32 random bytes in base64url. */
export const generateOpaqueToken = (type: McpTokenType) =>
  `${TOKEN_PREFIXES[type]}${randomBytes(32).toString('base64url')}`;

/** Tokens and codes are only ever stored as this hash. */
export const hashToken = (token: string) =>
  createHash('sha256').update(token, 'utf8').digest('hex');

const constantTimeEquals = (a: string, b: string) => {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
};

/** RFC 7636: code_verifier is 43-128 characters from the unreserved set. */
export const isValidCodeVerifier = (verifier: unknown): verifier is string =>
  typeof verifier === 'string' && /^[A-Za-z0-9\-._~]{43,128}$/.test(verifier);

/** An S256 code_challenge is the base64url SHA-256 of the verifier: always 43 characters. */
export const isValidS256Challenge = (challenge: unknown): challenge is string =>
  typeof challenge === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(challenge);

export const computeS256Challenge = (verifier: string) =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

export const verifyPkceS256 = (verifier: unknown, challenge: string) =>
  isValidCodeVerifier(verifier) && constantTimeEquals(computeS256Challenge(verifier), challenge);
