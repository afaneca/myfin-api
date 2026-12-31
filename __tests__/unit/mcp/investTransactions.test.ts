import { describe, expect, test } from 'vitest';
import {
  investTransactionTools,
  investTransactionView,
} from '../../../src/mcp/tools/investTransactions.js';

const tool = (name: string) => {
  const found = investTransactionTools.find((t) => t.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const accepts = (name: string, args: unknown) => tool(name).inputSchema.safeParse(args).success;

describe('investment transaction tools', () => {
  test('one read tool, three write tools, updates and deletes marked destructive', () => {
    const byName = Object.fromEntries(investTransactionTools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      'create_investment_transaction',
      'delete_investment_transaction',
      'search_investment_transactions',
      'update_investment_transaction',
    ]);
    expect(byName.search_investment_transactions.access).toBe('read');
    expect(byName.search_investment_transactions.annotations?.readOnlyHint).toBe(true);
    for (const name of [
      'create_investment_transaction',
      'update_investment_transaction',
      'delete_investment_transaction',
    ]) {
      expect(byName[name].access, name).toBe('write');
      expect(byName[name].description, name).toMatch(/confirm/i);
    }
    expect(byName.create_investment_transaction.annotations?.destructiveHint).toBe(false);
    expect(byName.update_investment_transaction.annotations?.destructiveHint).toBe(true);
    expect(byName.delete_investment_transaction.annotations?.destructiveHint).toBe(true);
  });

  test('create_investment_transaction', () => {
    const buy = { asset_id: 1, type: 'buy', date: '2026-12-10', units: 2.5, total_price: 250 };
    expect(accepts('create_investment_transaction', buy)).toBe(true);
    expect(accepts('create_investment_transaction', { ...buy, units: 0.123456 })).toBe(true);
    expect(accepts('create_investment_transaction', { ...buy, units: 0.1234567 })).toBe(false);
    expect(accepts('create_investment_transaction', { ...buy, units: 0 })).toBe(false);
    expect(accepts('create_investment_transaction', { ...buy, total_price: 1.005 })).toBe(false);
    expect(accepts('create_investment_transaction', { ...buy, type: 'dividend' })).toBe(false);
    expect(accepts('create_investment_transaction', { ...buy, date: '2026-02-30' })).toBe(false);
    expect(accepts('create_investment_transaction', { ...buy, note: 'x'.repeat(101) })).toBe(false);
    const sell = { ...buy, type: 'sell', fees_amount: 1.5 };
    expect(accepts('create_investment_transaction', sell)).toBe(true);

    const income = { asset_id: 1, type: 'income', date: '2026-12-10' };
    expect(accepts('create_investment_transaction', { ...income, total_price: 12 })).toBe(true);
    expect(accepts('create_investment_transaction', { ...income, units: 0.4 })).toBe(true);
    expect(accepts('create_investment_transaction', income)).toBe(false);
    expect(
      accepts('create_investment_transaction', { ...income, units: 0.4, total_price: 12 })
    ).toBe(false);
    expect(
      accepts('create_investment_transaction', { ...income, type: 'cost', total_price: 3 })
    ).toBe(true);
  });

  test('update and delete', () => {
    expect(accepts('update_investment_transaction', { transaction_id: 1, units: 3 })).toBe(true);
    expect(accepts('update_investment_transaction', { transaction_id: 1, type: 'sell' })).toBe(
      true
    );
    expect(accepts('update_investment_transaction', { units: 3 })).toBe(false);
    expect(accepts('update_investment_transaction', { transaction_id: 1, units: -1 })).toBe(false);
    expect(accepts('delete_investment_transaction', { transaction_id: 7 })).toBe(true);
    expect(accepts('delete_investment_transaction', {})).toBe(false);
    expect(accepts('search_investment_transactions', {})).toBe(true);
    expect(accepts('search_investment_transactions', { asset_id: 2, query: 'VWCE' })).toBe(true);
    expect(accepts('search_investment_transactions', { page_size: 500 })).toBe(false);
  });
});

describe('investTransactionView', () => {
  test('labels the type and keeps unit precision', () => {
    expect(
      investTransactionView({
        transaction_id: 5n,
        date_timestamp: Date.UTC(2026, 11, 10, 9) / 1000,
        trx_type: 'S',
        asset_type: 'Etf',
        note: '',
        total_price: '1234.5000',
        units: '1.234567',
        name: 'World ETF',
        ticker: 'WRLD',
        broker: '',
        asset_id: 3n,
        fees_taxes_amount: '1.2000',
        fees_taxes_units: '0.000000',
      })
    ).toEqual({
      transaction_id: 5,
      date: '2026-12-10',
      type: 'sell',
      asset: { asset_id: 3, name: 'World ETF', ticker: 'WRLD', type: 'Etf', broker: undefined },
      total_price: 1234.5,
      units: 1.234567,
      fees_amount: 1.2,
      fees_units: 0,
      note: undefined,
    });
  });
});
