# Year-by-year allocation

Where a year's income went: spending, savings, investments and the cash that is left. Code: `src/services/yearAllocationService.ts`. The allocation is part of `GET /stats/year-by-year-income-expense-distribution` (`allocation`), and the routes `GET /stats/year-allocation/summary` (every year side by side) and `GET /stats/year-allocation/transactions` (the transactions behind one figure) use the same filters, so the three always agree.

## How it works

- **Income** is every income transaction and **spending** every expense, on any account and including uncategorized ones. Transfers are never income or spending.
- **Savings** and **investments** are the money added to accounts of that type during the year:
  - transfers in from accounts of another type, less transfers out to them;
  - plus income recorded on those accounts (interest, dividends), less expenses recorded on them (fees).
- Transfers between two accounts of the same type are internal and don't count. A transfer from savings to investments lowers savings and raises investments by the same amount.
- **Remaining cash** is income less spending, savings and investments. Because income and expenses on savings and investment accounts count towards those accounts, remaining cash only changes with money in the other accounts. Example: 1,000 of salary, 200 moved to savings and 100 of interest paid into savings give income 1,100, savings 300 and remaining cash 800.
- Income and expenses in the Market changes category are left out of every figure, because they are changes in the value of investments, not money earned, spent or added. Their net amount is returned on its own as `market_changes`. See [account asset value](account-asset-value.md).
- Account types are the current ones, so changing an account's type moves its past transactions too. Categories excluded from budgets are still counted.
- All figures are flows for the year. They don't depend on opening balances or on market values.
- In the transaction list, each transaction is a deposit or a withdrawal for the selected kind, and `signed_amount` is negative for withdrawals. `id` is a category for income and spending (0 for uncategorized) and an account for savings and investments.

The category, entity and tag tables of the same screen keep their budget rules, including transfers to accounts excluded from budgets.
