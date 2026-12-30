# Investments

How the API tracks investment assets, their monthly values and their returns. Code: `src/services/investAssetService.ts`, `src/services/investTransactionsService.ts`, `src/services/investReportService.ts`, and the pure calculations in `src/utils/ReturnMetricsCalculator.ts`, `src/utils/ROICalculator.ts`, `src/utils/investmentFifo.ts`, `src/utils/cashValuation.ts` and `src/utils/marketValuation.ts`. Market prices: `src/services/marketData/`, `src/services/marketPriceService.ts` and `src/services/marketValuationService.ts`. User-facing explanations are on the [MyFin site](https://myfinbudget.com/docs/using-myfin/investments/).

## How it works

- An **asset** (`invest_assets`) has a name, type, optional ticker and broker, its current `units` and a `valuation_mode`: `manual` (the default), `cash` or `price`. An asset can belong to one investment account that follows its value (`accounts_account_id`, see [account asset value](account-asset-value.md)); that link never changes the asset.
- A **transaction** (`invest_transactions`) is a BUY (`B`), SELL (`S`), INCOME (`I`) or COST (`C`). `total_price` is in cents and `units` in `Decimal(16, 6)`. `fees_taxes_amount` is a fee paid from elsewhere (external); `fees_taxes_units` are units withheld from the asset (internal).
- An INCOME or COST has either an amount or units, never both, and the API rejects both. An INCOME with units is reinvested; an INCOME with an amount was paid out elsewhere. A COST with units removes units; a COST with an amount is money paid from elsewhere.
- **Monthly snapshots** (`invest_asset_evo_snapshot`, one row per asset and month) hold the running totals at the end of the month: units, invested, withdrawn, income, costs, fees, and the month's `current_value` with its `valuation_source`:
  - `observed`: a value the user typed. `observed_units` keeps the units it was typed for.
  - `legacy`: a value typed before value sources existed. It is treated as typed.
  - `carried`: copied forward from the last typed value. Typing a value also fills the next six months this way.
  - `generated`: a starting row written by a rebuild.
  - `auto`: computed by MyFin, from transactions for a `cash` asset or from market prices for a `price` asset.
- Adding, editing or deleting a transaction rebuilds the asset's snapshots from the transaction's month (`recalculateSnapshotForAssetsIncrementally`), rewrites the totals of every later row (`rewriteSnapshotsAfterMonth`) while keeping their values, and recomputes the values of `cash` and `price` assets.
- `POST /invest/assets/recalculate` rebuilds every asset's units and totals from its transactions, keeps the values, and returns the months whose data looks wrong. It is the repair tool.
- **Cash-like assets** (`valuation_mode = 'cash'`, shown as "From transactions") have 1 unit per unit of currency. Each month's value is the previous value plus money in and interest, minus money out and costs (`src/utils/cashValuation.ts`). `POST /invest/assets/:id/value/:year/:month/use-calculated` replaces a typed month with the calculated value, for `cash` and `price` assets alike.
- **Market-priced assets** (`valuation_mode = 'price'`, shown as "Market price") are ETFs, stocks, crypto, index funds or investment funds linked to a symbol (`price_symbol`). Each month's value is the units held at the end of the month × the month's last close on or before its last day (`src/utils/marketValuation.ts`). Each month stands on its own, so a typed month doesn't change the months after it, and `price_used` keeps the close behind the value.
  - Prices come from one provider behind the `MarketDataProvider` interface (`src/services/marketData/types.ts`). Today that is Yahoo Finance (`yahooProvider.ts`), and nothing outside that folder knows which provider is used.
  - Daily closes and splits are public data, stored once per symbol for the whole server in `market_prices` and `market_splits`, with no user data. Only symbols are sent to the provider. Search results and quotes are cached in memory for three hours.
  - A nightly job (`src/utils/marketDataScheduler.ts`, 22:30 server time) fetches each symbol in use once, a second apart, and values the current and previous month of every linked asset. Linking an asset stores the prices from its first transaction and values the current month. A transaction change fetches missing months once, outside the database transaction. A failure keeps the last values; an unknown symbol sets `price_status = 'not_found'`.
  - Stored closes are the real prices of each day. The provider's split-adjusted history is converted back with the split ratios (`unadjustForSplits`). A split found after an asset was linked sets `price_status = 'split'` until a transaction on or after the split is recorded or the user dismisses it, because the units held have probably changed.
  - `MARKET_DATA_ENABLED=false` turns market prices off for the whole server: nothing is fetched and the option is hidden. An asset already linked to a symbol keeps its link and can still be edited.
- **Returns** (`GET /invest/assets/stats`, built by `calculatePeriodReturnMetrics`):
  - simple ROI: gain over money put in,
  - portfolio return: monthly Modified Dietz returns linked together (a time-weighted return), cumulative and annualized,
  - personal return: XIRR on the real cash flows, annualized.
  When a month's data can't be trusted, the result carries `data_issues` (for example `missing_valuation`, `possible_rollover_corruption`, `income_after_large_withdrawal`) so the apps can explain the number or leave it out.
- The **annual report** (`/invest/reports`) can be filtered by asset. The broker is a field on each asset, so an asset belongs to one broker, and the same fund held at two brokers is two assets with separate FIFO queues. The report matches sells to buys in FIFO order per asset (`src/utils/investmentFifo.ts`) to work out realized gains, and separates gains on holdings kept under 365 days, which Portuguese income tax treats differently.

## What must always stay true

- A value the user typed (`observed` or `legacy`) is never replaced by a computed one, unless the user asks for the calculated value.
- Snapshot totals always equal what the asset's transactions add up to. A rebuild changes units and totals only, never typed values.
- A market price is only used when it is in the user's main currency. A price in another currency gives no value (`null`), and `priceToValueCents` in `src/utils/marketValuation.ts` is the only place a price becomes a value.
- No user data leaves the server for market prices: only symbols and dates.
- External fees (`fees_taxes_amount`, COST as an amount) count as money out in returns. Internal fees (units) only lower the units held.
- Return calculations stay pure functions in `src/utils`, covered by unit tests (`returnMetricsCalculator.test.ts`, `roiCalculator.test.ts`, `investmentFifo.test.ts`, `cashValuation.test.ts`). Tests use invented numbers, never real account data.

## Decisions

- **Typed values win over computed ones,** so a value the user entered never gets overwritten without them asking.
- **Cash-like balances follow the meaning returns already give each transaction.** Interest, tax and costs in units change the balance; cash INCOME, COST as an amount and external fees were paid from elsewhere and leave it alone. Otherwise returns would count them twice.
- **A month is split at a full exit.** When every unit is sold, the return is measured up to the sale at value 0 and restarts at the next funded buy. Measuring the whole month after an early full sale left a tiny denominator that inflated returns.
- **Months that start with nothing held and have no funded buy are left out** of the time-weighted return. There is no money in them, so there is no return to measure.
- **Interest that lands on a small balance after a large withdrawal is flagged, not corrected** (`income_after_large_withdrawal`). Banks pay interest at different times, so moving it to another month automatically would be wrong as often as right.
- **Market price is a per-asset choice, with a server-wide switch.** Each asset picks manual, from transactions or market price, and a self-hosted server can turn market prices off entirely, for example when it runs offline.
- **One price provider, Yahoo Finance, behind a small interface.** A single source keeps it simple, and the interface keeps a fix or a replacement inside `src/services/marketData/`.
- **Only the user's main currency,** like the rest of MyFin. Converting currencies would belong in `priceToValueCents`, the one place prices become values.
- **Prices are shared per symbol, not stored per user,** so the server asks for each symbol once a night whatever the number of users, and no user data is sent.
- **A typed value still wins over a market value,** for the same reason as for cash-like assets.
- **FIFO lots keep a fixed cost per unit.** A BUY lot costs the full amount paid, units received as INCOME cost nothing, and units that leave without a sale (COST units, fee units) leave the oldest lots without a gain or loss.
