import { describe, expect, test } from 'vitest';
import { amount, centsToAmount, isoDate, yearMonth } from '../../../src/mcp/tools/format.js';

describe('MCP tool formatting', () => {
  test('converts cents to decimal amounts', () => {
    expect(centsToAmount(12345)).toBe(123.45);
    expect(centsToAmount(-5)).toBe(-0.05);
    expect(centsToAmount(10n)).toBe(0.1);
    expect(centsToAmount(null)).toBe(0);
  });

  test('normalizes decimal amounts from numbers and strings', () => {
    expect(amount('8261.76')).toBe(8261.76);
    expect(amount(-289615.43000000005)).toBe(-289615.43);
    expect(amount(2333.3333333333335)).toBe(2333.33);
    expect(amount('not a number')).toBe(0);
    expect(amount(undefined)).toBe(0);
  });

  test('formats dates and months', () => {
    expect(isoDate(1796860800)).toBe('2026-12-10');
    expect(isoDate(0)).toBeNull();
    expect(yearMonth(2026, 3)).toBe('2026-03');
  });
});
