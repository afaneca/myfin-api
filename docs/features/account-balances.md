# Account balances

How the API keeps each account's balance and its month-by-month history right. Code: `src/services/accountService.ts` (rebuild, account delete) and `src/services/transactionService.ts` (add, edit, delete).

## How it works

- A transaction's `amount` is positive. Its type gives the sign: income (`I`) adds to `accounts_account_to_id`, expense (`E`) takes from `accounts_account_from_id`, and a transfer (`T`) takes from the source and adds to the destination.
- `accounts.current_balance` is the balance after all of the account's transactions, in cents.
- `balances_snapshot` holds one row per account and month with the balance at the end of that month. A month without a row has the balance of the latest earlier month that has one. Every reader looks balances up this way, including the net worth history (`getUserAccountsBalanceSnapshot`).
- Adding, editing or deleting a transaction rebuilds each affected account with `recalculateBalanceForAccountIncrementally`. An edit rebuilds both the old and the new accounts, from the earlier of the old and new dates. The rebuild:
  1. deletes every snapshot of the account from the start month onward,
  2. starts from the balance two months before the start month,
  3. replays every transaction from the month before the start month onward, future-dated ones included, writing each transaction's month and the next two,
  4. returns the final balance, which is saved as `current_balance`.
- Deleting an account deletes its transactions and snapshots, then rebuilds every other account its transfers touched, all in one database transaction.
- `GET /accounts/recalculate-balance/all` rebuilds every account of the user from its first transaction. It is the repair tool when balances look wrong.

## What must always stay true

- `current_balance` equals the sum of the account's signed transactions, whatever their dates.
- No snapshot after a changed month keeps a value from before the change.
- Every change that touches an account's transactions (bulk imports, backup restore, demo data and account deletion included) ends with a rebuild of that account. Adding, editing or deleting a transaction and deleting an account do it in the same database transaction as the change.
- A rebuild only touches the account it was asked for.

Integration tests for these cases are in `__tests__/integration/transaction.integration.test.ts` and `account.integration.test.ts`.

## Decisions

- **Future-dated transactions count in `current_balance` as soon as they are saved.** Before, a transaction dated in a later month was left out, and nothing added it once its date came, so the balance stayed wrong.
- **Balances are rebuilt when transactions change, not by a scheduled job,** so the API needs no job runner.
- **A rebuild deletes every later snapshot before replaying,** so no month keeps a value from an older state (fixed with PR #317).
- **Deleting an account rebuilds the accounts on the other side of its transfers,** because deleting the transfers changes their balances too (PR #317).
- **Accounts marked "exclude from budgets" still keep normal balances.** The flag only changes budget figures: transfers into such an account count as expenses there, which suits credit cards and loans.

## Year-by-year allocation

The annual allocation and its transaction lists share the filters in `src/services/yearAllocationService.ts`. Income and spending include uncategorized income and expense entries. Transfers count separately, based on the current account types even for categories excluded from budgets. Transfers between accounts of the same type are internal. A transfer from savings to investments reduces savings and increases investments by the same amount. Remaining cash is the year's income less expenses and net transfers into savings and investments. It is a flow for the year, independent of opening balances and market values.

The existing category, entity and tag tables keep their budget rules, including transfers to accounts excluded from budgets.
