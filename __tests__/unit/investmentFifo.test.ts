import { expect, test } from 'vitest';
import { calculateHoldings } from '../../src/utils/investmentFifo.js';

const buy = {
  trx_type: 'B',
  units: 10,
  total_price: 100000,
  fees_taxes_amount: 1000,
  date_timestamp: 1,
};
test('FIFO assigns fees to matched and remaining units, preserving zero-cost income', () => {
  const result = calculateHoldings(
    [
      buy,
      { ...buy, date_timestamp: 2, trx_type: 'I', total_price: 0, fees_taxes_amount: 0, units: 1 },
      {
        ...buy,
        date_timestamp: 3,
        trx_type: 'S',
        total_price: 60000,
        fees_taxes_amount: 500,
        units: 5,
      },
      { ...buy, date_timestamp: 4, trx_type: 'C', total_price: 0, fees_taxes_amount: 0, units: 1 },
    ],
    600
  );
  expect(result).toEqual({
    cost_basis: 404,
    avg_cost_per_unit: 80.8,
    realized_gain: 90,
    unrealized_gain: 196,
  });
});
test('preserves one micro-unit and flags unmatched sales', () => {
  expect(calculateHoldings([{ ...buy, units: 0.000001 }], 1100).cost_basis).toBe(1010);
  expect(calculateHoldings([{ ...buy, trx_type: 'S' }], 0).cost_basis).toBeNull();
});
