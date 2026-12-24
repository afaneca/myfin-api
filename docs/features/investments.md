# Investments

How the API tracks investment assets, their monthly values and their returns. Code: `src/services/investAssetService.ts`, `src/services/investTransactionsService.ts`, `src/services/investReportService.ts`, and the pure calculations in `src/utils/ReturnMetricsCalculator.ts`, `src/utils/ROICalculator.ts`, `src/utils/investmentFifo.ts` and `src/utils/cashValuation.ts`. User-facing explanations are on the [MyFin site](https://myfinbudget.com/docs/using-myfin/investments/).

## How it works

- An **asset** (`invest_assets`) has a name, type, optional ticker and broker, its current `units` and a `valuation_mode`: `manual` (the default) or `cash`. Assets aren't linked to MyFin accounts.
- A **transaction** (`invest_transactions`) is a BUY (`B`), SELL (`S`), INCOME (`I`) or COST (`C`). `total_price` is in cents and `units` in `Decimal(16, 6)`. `fees_taxes_amount` is a fee paid from elsewhere (external); `fees_taxes_units` are units withheld from the asset (internal).
- An INCOME or COST has either an amount or units, never both, and the API rejects both. An INCOME with units is reinvested; an INCOME with an amount was paid out elsewhere. A COST with units removes units; a COST with an amount is money paid from elsewhere.
- **Monthly snapshots** (`invest_asset_evo_snapshot`, one row per asset and month) hold the running totals at the end of the month: units, invested, withdrawn, income, costs, fees, and the month's `current_value` with its `valuation_source`:
  - `observed`: a value the user typed. `observed_units` keeps the units it was typed for.
  - `legacy`: a value typed before value sources existed. It is treated as typed.
  - `carried`: copied forward from the last typed value. Typing a value also fills the next six months this way.
  - `generated`: a starting row written by a rebuild.
  - `auto`: computed from transactions for a `cash` asset.
- Adding, editing or deleting a transaction rebuilds the asset's snapshots from the transaction's month (`recalculateSnapshotForAssetsIncrementally`), rewrites the totals of every later row (`rewriteSnapshotsAfterMonth`) while keeping their values, and for `cash` assets recomputes the values (`recalculateCashValuationFrom`).
- `POST /invest/assets/recalculate` rebuilds every asset's units and totals from its transactions, keeps the values, and returns the months whose data looks wrong. It is the repair tool.
- **Cash-like assets** (`valuation_mode = 'cash'`, shown as "From transactions") have 1 unit per unit of currency. Each month's value is the previous value plus money in and interest, minus money out and costs (`src/utils/cashValuation.ts`). `POST /invest/assets/:id/value/:year/:month/use-calculated` replaces a typed month with the calculated value.
- **Returns** (`GET /invest/assets/stats`, built by `calculatePeriodReturnMetrics`):
  - simple ROI: gain over money put in,
  - portfolio return: monthly Modified Dietz returns linked together (a time-weighted return), cumulative and annualized,
  - personal return: XIRR on the real cash flows, annualized.
  When a month's data can't be trusted, the result carries `data_issues` (for example `missing_valuation`, `possible_rollover_corruption`, `income_after_large_withdrawal`) so the apps can explain the number or leave it out.
- The **annual report** (`/invest/reports`) matches sells to buys in FIFO order (`src/utils/investmentFifo.ts`) to work out realized gains, and separates gains on holdings kept under 365 days, which Portuguese income tax treats differently.

## What must always stay true

- A value the user typed (`observed` or `legacy`) is never replaced by a computed one, unless the user asks for the calculated value.
- Snapshot totals always equal what the asset's transactions add up to. A rebuild changes units and totals only, never typed values.
- External fees (`fees_taxes_amount`, COST as an amount) count as money out in returns. Internal fees (units) only lower the units held.
- Return calculations stay pure functions in `src/utils`, covered by unit tests (`returnMetricsCalculator.test.ts`, `roiCalculator.test.ts`, `investmentFifo.test.ts`, `cashValuation.test.ts`). Tests use invented numbers, never real account data.

## Decisions

- **Typed values win over computed ones,** so a value the user entered never gets overwritten without them asking.
- **Cash-like balances follow the meaning returns already give each transaction.** Interest, tax and costs in units change the balance; cash INCOME, COST as an amount and external fees were paid from elsewhere and leave it alone. Otherwise returns would count them twice.
- **A month is split at a full exit.** When every unit is sold, the return is measured up to the sale at value 0 and restarts at the next funded buy. Measuring the whole month after an early full sale left a tiny denominator that inflated returns.
- **Months that start with nothing held and have no funded buy are left out** of the time-weighted return. There is no money in them, so there is no return to measure.
- **Interest that lands on a small balance after a large withdrawal is flagged, not corrected** (`income_after_large_withdrawal`). Banks pay interest at different times, so moving it to another month automatically would be wrong as often as right.
- **FIFO lots keep a fixed cost per unit.** A BUY lot costs the full amount paid, units received as INCOME cost nothing, and units that leave without a sale (COST units, fee units) leave the oldest lots without a gain or loss.
