# Year planner

How money moves between categories and months when a user plans a whole year. Code: `src/services/annualPlanService.ts` (plan, save, overview) on top of `src/services/budgetYearSummaryService.ts` (planned and actual amounts per month). Routes are under `/budgets/annual/:year`.

## How it works

- The planner is off until the user turns it on (`users.annual_planning_enabled`, `PUT /users/annual-planning`). While it is off, the overview answers `{ enabled: false }`.
- A year's plan has three parts:
  - **Margins** (`category_annual_plans`): extra money for the year on top of a category's monthly budgets. A row turns planning on for that category. `keep_surplus` says whether the category keeps what it doesn't spend in a month.
  - **Routes** (`category_surplus_routes`): a share, in percent, of a category's monthly surplus sent to another category.
  - **Moves** (`annual_plan_moves`): one-off amounts moved from a planned category's available money to another planned category, or out of the budget when the destination is null.
- Nothing is stored as a balance. `GET /budgets/annual/:year` computes the whole year on every request with `computeAnnualPlan`, from the plan, the monthly budgets and the transactions. Changing a past budget or transaction changes the result straight away.
- For each finished month that has a budget, in calendar order, every category's surplus is planned minus actual (negative when overspent):
  - A planned category adds the surplus to its pool, which starts at the margin. A positive surplus first refills the pool back to zero if it was negative, then is split by the category's routes. The rest stays in the pool, or leaves the budget when `keep_surplus` is false.
  - A category without a margin has no pool. A positive surplus is split by its routes, and whatever isn't sent leaves the budget, like an overspent month's deficit does.
  - Routed amounts are rounded down to the cent, and the leftover cents stay with the source. Money reaches the destinations after every source of that month was handled, and money received is never routed again.
- Moves are applied after the finished months.
- `free_now` is the pool plus what is left of the current month's budget. Pace compares spending so far with the budgets and margin expected by today: red when `free_now` is negative, amber when spending is ahead of the expected amount by more than 5% of the category's yearly total (margin, budgets and money received), green otherwise. Months without a budget yet are estimated from the latest budget.
- A year without a plan of its own shows the latest earlier year's margins and routes (`inherited: true`). Its first save stores them as the year's own. Moves are never inherited.
- Saves send the year's `version`. A save with an older version gets a 409, so two devices can't overwrite each other's changes. The MCP tools change one item at a time under the same lock (`editYear`).
- Months follow the server's local time, like the rest of the budget code.

## What must always stay true

- Only active categories of the user that aren't excluded from budgets can have a margin or appear in a route. Only planned categories can receive a route or a move.
- A category sends at most 100% of its surplus, has at most one route to each destination, and never routes or moves money to itself.
- A move can't take more than the source's `free_now` (checked by `addMove`, used by the MCP tool).
- Older clients that leave out `keep_surplus` or `moves` keep the saved values. A save that sends `moves` replaces them all.
- Backups list the planner's tables by hand (`src/utils/backupManager.ts`), and a restore accepts backups made before a field existed. A new planner table or column must be added there too. Deleting a category or a user removes its planner rows through the foreign keys.

Tests: `__tests__/unit/annualPlanService.test.ts` for the computation and `__tests__/integration/annualPlan.integration.test.ts` for the routes.

## Decisions

- **Money received through a route is never routed again,** so there are no chains or cycles.
- **A positive month refills an overspent pool before anything is routed.** The rest is routed, and what isn't routed stays in the source.
- **Investments and savings stay out of the planner.** Any budget category can send its surplus, but only categories with a margin can receive it, and categories excluded from budgets can't take part. Route rows without a destination come from an earlier draft and are ignored.
- **Moves belong to the year they were made in,** so a new year starts without them.
