import { prisma } from '../../../src/config/prisma.js';

export default async () => {
  await prisma.$transaction([
    prisma.mcp_tokens.deleteMany(),
    prisma.mcp_grants.deleteMany(),
    prisma.mcp_auth_codes.deleteMany(),
    prisma.mcp_oauth_clients.deleteMany(),
    prisma.annual_plan_moves.deleteMany(),
    prisma.category_surplus_routes.deleteMany(),
    prisma.category_annual_plans.deleteMany(),
    prisma.annual_plan_years.deleteMany(),
    prisma.transaction_has_tags.deleteMany(),
    prisma.transactions.deleteMany(),
    prisma.balances_snapshot.deleteMany(),
    prisma.budgets_has_categories.deleteMany(),
    prisma.invest_asset_evo_snapshot.deleteMany(),
    prisma.invest_desired_allocations.deleteMany(),
    prisma.invest_transactions.deleteMany(),
    prisma.invest_assets.deleteMany(),
    prisma.rules.deleteMany(),
    prisma.tags.deleteMany(),
    prisma.categories.deleteMany(),
    prisma.entities.deleteMany(),
    prisma.budgets.deleteMany(),
    prisma.goal_has_account.deleteMany(),
    prisma.goals.deleteMany(),
    prisma.accounts.deleteMany(),
    prisma.otp_codes.deleteMany(),
    prisma.users.deleteMany(),
    prisma.market_prices.deleteMany(),
    prisma.market_splits.deleteMany(),
  ]);
};
