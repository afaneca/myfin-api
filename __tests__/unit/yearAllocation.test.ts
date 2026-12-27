import { expect, test } from 'vitest';
import { summarize } from '../../src/services/yearAllocationService.js';

test('keeps negative flows and adds integer cents before converting to display units', () => {
  const group = { group_id: 1n, group_name: 'Savings' };
  expect(
    summarize([
      { ...group, deposits: 10n, withdrawals: 40n },
      { ...group, group_id: 2n, deposits: 20n, withdrawals: 0n },
    ])
  ).toMatchObject({
    cents: -10n,
    data: { deposits: 0.3, withdrawals: 0.4, net: -0.1, items: [{ net: -0.3 }, { net: 0.2 }] },
  });
  expect(summarize([]).data).toEqual({ items: [], net: 0, deposits: 0, withdrawals: 0 });
});
