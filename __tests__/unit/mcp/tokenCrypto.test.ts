import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  computeS256Challenge,
  generateOpaqueToken,
  hashToken,
  isValidCodeVerifier,
  isValidS256Challenge,
  verifyPkceS256,
} from '../../../src/mcp/oauth/tokenCrypto.js';

describe('MCP token hashing', () => {
  test('tokens are random, prefixed by type and long enough', () => {
    const a = generateOpaqueToken('access');
    const b = generateOpaqueToken('access');
    expect(a).not.toBe(b);
    expect(a.startsWith('mfa_')).toBe(true);
    expect(generateOpaqueToken('refresh').startsWith('mfr_')).toBe(true);
    expect(generateOpaqueToken('manual').startsWith('mft_')).toBe(true);
    expect(a.length).toBeGreaterThanOrEqual(4 + 43);
  });

  test('hashToken is the hex SHA-256 of the token and never the token itself', () => {
    const token = generateOpaqueToken('manual');
    const hash = hashToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(hash).not.toContain(token.slice(4));
  });
});

describe('PKCE S256', () => {
  // Test vector from RFC 7636 appendix B
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

  test('matches the RFC 7636 example', () => {
    expect(computeS256Challenge(verifier)).toBe(challenge);
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
  });

  test('rejects a wrong or malformed verifier', () => {
    expect(verifyPkceS256(`${verifier.slice(0, -1)}A`, challenge)).toBe(false);
    expect(verifyPkceS256('short', challenge)).toBe(false);
    expect(verifyPkceS256(undefined, challenge)).toBe(false);
    expect(verifyPkceS256(challenge, challenge)).toBe(false);
  });

  test('validates verifier and challenge formats', () => {
    expect(isValidCodeVerifier('a'.repeat(43))).toBe(true);
    expect(isValidCodeVerifier('a'.repeat(42))).toBe(false);
    expect(isValidCodeVerifier('a'.repeat(129))).toBe(false);
    expect(isValidCodeVerifier(`${'a'.repeat(42)}!`)).toBe(false);
    expect(isValidS256Challenge(challenge)).toBe(true);
    expect(isValidS256Challenge('plain-challenge')).toBe(false);
  });
});
