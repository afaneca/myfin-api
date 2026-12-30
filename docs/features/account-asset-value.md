# Accounts that follow their assets' value

An investment account can be linked to some of the user's investment assets, so MyFin shows how far the account balance is from the assets' value. The user then adds the difference as a transaction with one confirmation. Code: `src/services/accountAssetValueService.ts` and `src/utils/marketChangesSql.ts`.

## How it works

- `accounts.follows_asset_value` turns the link on. Only investment accounts (`INVAC`) can have it. `invest_assets.accounts_account_id` says which account an asset belongs to, so an asset belongs to one account at most: two accounts holding the same asset would count its value twice.
- `POST` and `PUT /accounts` take optional `follows_asset_value` and `asset_ids`. A field left out keeps the stored value, so clients that don't know about links (older Android versions) never change them. Turning the link off, or changing the account to another type, unlinks its assets. Deleting an account unlinks its assets; deleting an asset removes it from its account.
- An asset's value is its latest monthly value up to the current month, the same `current_value` the Investments screen shows. Its month is the latest month with a typed or computed value (`observed`, `legacy` or `auto`), so a value carried forward from an older month is marked `is_outdated`.
- The accounts list adds `linked_assets`, `assets_value` and `asset_value_difference` (assets value minus balance, in currency units) to accounts that follow their assets, with two extra queries in all.
- `POST /accounts/:id/asset-value` adds the difference: an income into the account for a gain, an expense from it for a loss, through `TransactionService.createTransaction`, so balances are rebuilt as usual. The client sends the difference the user confirmed. The server locks the account, computes it again and answers 409 if it changed, so a changed balance or value never adds the wrong amount.
- `GET` and `POST /accounts/:id/asset-value/older-updates` list the account's income and expenses outside Market changes (filtered by category and description) and move the chosen ones to Market changes in one database transaction. Only the category changes, so balances stay the same.

## The Market changes category

- Each user has at most one, marked by `categories.system_key = 'market_changes'` and never found by name, since the user can rename it. It is created the first time an account starts following its assets, named in the request's language (`accountAssetValue.marketChangesCategory`). A unique index on `(users_user_id, system_key)` keeps a race from creating two, and a numbered name is used if the user already has a category with that name.
- It can't be deleted (`CategoryErrorCodes.ManagedCategoryCannotBeDeleted`), even when unused. Deleting all of a user's data still removes it. It is always excluded from budgets, whatever a client sends.
- Its income and expenses count for balances and net worth, but they are not income or expenses: every sum of income or expenses leaves them out with `notMarketChangeSql()` (category, entity and tag totals, the dashboard, month by month, budgets and their matrix and year summary, the investment-account correction in budgets, and Year by Year with its allocation, comparison and transaction lists). Budget category lists leave the category out entirely. Transfers always count, whatever their category.
- In Year by Year they are also not money added to savings or investments, so remaining cash doesn't change. The net amount left out is returned as `allocation.market_changes`.
- Backups keep `system_key`, `follows_asset_value` and the asset links.

## Decisions

- **Transactions always drive the balance.** MyFin never adds a value change by itself; it only shows the difference and adds it once the user confirms. A balance taken straight from the assets would break the rule that a balance is the sum of its transactions.
- **One category managed by MyFin, not a flag on each transaction**, so every client that can pick a category (web, Android, import, rules, MCP) works unchanged, and moving old transactions into it fixes past years too.
- **Investment accounts only.** On savings accounts the difference is usually interest, which is real income.
