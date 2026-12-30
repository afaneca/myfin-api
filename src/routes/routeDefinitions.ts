import express from 'express';
import type { Express, RequestHandler } from 'express-serve-static-core';
import AccountController from '../controllers/accountController.js';
import BudgetController from '../controllers/budgetController.js';
import CategoryController from '../controllers/categoryController.js';
import EntityController from '../controllers/entityController.js';
import GoalController from '../controllers/goalController.js';
import InvestAssetsController from '../controllers/investAssetsController.js';
import InvestReportsController from '../controllers/investReportsController.js';
import InvestTransactionsController from '../controllers/investTransactionsController.js';
import McpController from '../controllers/mcpController.js';
import RuleController from '../controllers/ruleController.js';
import SetupController from '../controllers/setupController.js';
import StatsController from '../controllers/statsController.js';
import TagController from '../controllers/tagController.js';
import TransactionController from '../controllers/transactionController.js';
import UserController from '../controllers/userController.js';
import { isMcpEnabled } from '../mcp/config.js';

export type RouteMethod = 'get' | 'post' | 'put' | 'delete' | 'patch';

type ControllerModule = Record<string, RequestHandler>;

export type RouteDefinition = {
  method: RouteMethod;
  path: string;
  handlerName: string;
};

export type RouteGroup = {
  tag: string;
  basePath: string;
  controller: ControllerModule;
  controllerSourceBaseUrl: string;
  routes: RouteDefinition[];
  /** When set, the group is only registered while this returns true. */
  isEnabled?: () => boolean;
};

export const routeGroups: RouteGroup[] = [
  {
    tag: 'Users',
    basePath: '/users',
    controller: UserController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/userController', import.meta.url).href,
    routes: [
      { method: 'post', path: '/', handlerName: 'createOne' },
      { method: 'put', path: '/changePW/', handlerName: 'changeUserPassword' },
      { method: 'post', path: '/demo/', handlerName: 'autoPopulateDemoData' },
      { method: 'put', path: '/changeCurrency', handlerName: 'changeCurrency' },
      { method: 'put', path: '/annual-planning', handlerName: 'setAnnualPlanning' },
      { method: 'put', path: '/announcements', handlerName: 'updateAnnouncementSettings' },
    ],
  },
  {
    tag: 'User Data',
    basePath: '/user',
    controller: UserController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/userController', import.meta.url).href,
    routes: [
      {
        method: 'get',
        path: '/categoriesEntitiesTags',
        handlerName: 'getUserCategoriesAndEntities',
      },
      { method: 'get', path: '/backup', handlerName: 'backupUser' },
      { method: 'put', path: '/restore', handlerName: 'restoreUser' },
    ],
  },
  {
    tag: 'Auth',
    basePath: '/auth',
    controller: UserController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/userController', import.meta.url).href,
    routes: [
      { method: 'post', path: '/', handlerName: 'attemptLogin' },
      { method: 'post', path: '/recovery/sendOtp', handlerName: 'sendOtpForRecovery' },
      { method: 'post', path: '/recovery/setNewPassword', handlerName: 'setNewPassword' },
    ],
  },
  {
    tag: 'Session',
    basePath: '/validity',
    controller: UserController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/userController', import.meta.url).href,
    routes: [{ method: 'post', path: '/', handlerName: 'checkSessionValidity' }],
  },
  {
    tag: 'Accounts',
    basePath: '/accounts',
    controller: AccountController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/accountController', import.meta.url).href,
    routes: [
      { method: 'post', path: '/', handlerName: 'createAccount' },
      { method: 'get', path: '/', handlerName: 'getAllAccountsForUser' },
      { method: 'delete', path: '/', handlerName: 'deleteAccount' },
      { method: 'put', path: '/', handlerName: 'updateAccount' },
      {
        method: 'get',
        path: '/stats/balance-snapshots/',
        handlerName: 'getUserAccountsBalanceSnapshot',
      },
      {
        method: 'get',
        path: '/recalculate-balance/all',
        handlerName: 'recalculateAllUserAccountsBalances',
      },
      { method: 'get', path: '/:id/asset-value', handlerName: 'getAccountAssetValue' },
      { method: 'post', path: '/:id/asset-value', handlerName: 'updateToAssetValue' },
      {
        method: 'get',
        path: '/:id/asset-value/older-updates',
        handlerName: 'getOlderAssetValueUpdates',
      },
      {
        method: 'post',
        path: '/:id/asset-value/older-updates',
        handlerName: 'moveOlderAssetValueUpdates',
      },
    ],
  },
  {
    tag: 'Budgets',
    basePath: '/budgets',
    controller: BudgetController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/budgetController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllBudgetsForUser' },
      {
        method: 'get',
        path: '/filteredByPage/:page',
        handlerName: 'getFilteredBudgetsForUserByPage',
      },
      { method: 'post', path: '/step0', handlerName: 'addBudgetStep0' },
      { method: 'post', path: '/step1', handlerName: 'createBudget' },
      { method: 'get', path: '/matrix', handlerName: 'getBudgetMatrix' },
      { method: 'get', path: '/annual/:year/summary', handlerName: 'getBudgetYearSummary' },
      { method: 'get', path: '/annual/:year/config', handlerName: 'getAnnualPlanConfig' },
      { method: 'put', path: '/annual/:year/config', handlerName: 'saveAnnualPlanConfig' },
      { method: 'get', path: '/annual/:year', handlerName: 'getAnnualPlanOverview' },
      {
        method: 'put',
        path: '/:id/description',
        handlerName: 'updateBudgetDescription',
      },
      { method: 'get', path: '/:id', handlerName: 'getBudget' },
      { method: 'put', path: '/', handlerName: 'updateBudget' },
      { method: 'put', path: '/status', handlerName: 'changeBudgetStatus' },
      { method: 'delete', path: '/', handlerName: 'removeBudget' },
      { method: 'get', path: '/list/summary', handlerName: 'getBudgetsListForUser' },
      { method: 'put', path: '/:id', handlerName: 'updateBudgetCategoryPlannedValues' },
    ],
  },
  {
    tag: 'Categories',
    basePath: '/cats',
    controller: CategoryController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/categoryController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllCategoriesForUser' },
      { method: 'post', path: '/', handlerName: 'createCategory' },
      { method: 'delete', path: '/', handlerName: 'deleteCategory' },
      { method: 'put', path: '/', handlerName: 'updateCategory' },
    ],
  },
  {
    tag: 'Entities',
    basePath: '/entities',
    controller: EntityController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/entityController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllEntitiesForUser' },
      { method: 'post', path: '/', handlerName: 'createEntity' },
      { method: 'delete', path: '/', handlerName: 'deleteEntity' },
      { method: 'put', path: '/', handlerName: 'updateEntity' },
    ],
  },
  {
    tag: 'Rules',
    basePath: '/rules',
    controller: RuleController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/ruleController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllRulesForUser' },
      { method: 'post', path: '/', handlerName: 'createRule' },
      { method: 'delete', path: '/', handlerName: 'deleteRule' },
      { method: 'put', path: '/', handlerName: 'updateRule' },
    ],
  },
  {
    tag: 'Stats',
    basePath: '/stats',
    controller: StatsController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/statsController', import.meta.url).href,
    routes: [
      {
        method: 'get',
        path: '/dashboard/month-expenses-income-distribution',
        handlerName: 'getExpensesIncomeDistributionForMonth',
      },
      {
        method: 'get',
        path: '/stats/monthly-patrimony-projections',
        handlerName: 'getMonthlyPatrimonyProjections',
      },
      { method: 'get', path: '/userStats', handlerName: 'getUserCounterStats' },
      {
        method: 'get',
        path: '/category-expenses-evolution',
        handlerName: 'getCategoryEntityTagExpensesEvolution',
      },
      {
        method: 'get',
        path: '/category-income-evolution',
        handlerName: 'getCategoryEntityTagIncomeEvolution',
      },
      {
        method: 'get',
        path: '/year-by-year-income-expense-distribution',
        handlerName: 'getYearByYearIncomeExpenseDistribution',
      },
      {
        method: 'get',
        path: '/year-allocation/summary',
        handlerName: 'getYearAllocationSummary',
      },
      {
        method: 'get',
        path: '/year-allocation/transactions',
        handlerName: 'getYearAllocationTransactions',
      },
      { method: 'get', path: '/dashboard/month-by-month', handlerName: 'getMonthByMonthData' },
    ],
  },
  {
    tag: 'Transactions',
    basePath: '/trxs',
    controller: TransactionController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/transactionController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getTransactionsForUser' },
      { method: 'get', path: '/filteredByPage/:page', handlerName: 'getFilteredTrxByPage' },
      { method: 'post', path: '/step0', handlerName: 'createTransactionStep0' },
      { method: 'post', path: '/step1', handlerName: 'createTransaction' },
      { method: 'delete', path: '/', handlerName: 'deleteTransaction' },
      { method: 'put', path: '/', handlerName: 'updateTransaction' },
      {
        method: 'get',
        path: '/inMonthAndCategory',
        handlerName: 'getAllTransactionsForUserInCategoryAndInMonth',
      },
      { method: 'post', path: '/auto-cat-trx', handlerName: 'autoCategorizeTransaction' },
      { method: 'post', path: '/import/step0', handlerName: 'importTransactionsStep0' },
      { method: 'post', path: '/import/step1', handlerName: 'importTransactionsStep1' },
      { method: 'post', path: '/import/step2', handlerName: 'importTransactionsStep2' },
    ],
  },
  {
    tag: 'Invest Assets',
    basePath: '/invest/assets',
    controller: InvestAssetsController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/investAssetsController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllAssetsForUser' },
      { method: 'post', path: '/', handlerName: 'createAsset' },
      { method: 'delete', path: '/:id', handlerName: 'deleteAsset' },
      { method: 'put', path: '/:id', handlerName: 'updateAsset' },
      { method: 'put', path: '/:id/value', handlerName: 'updateCurrentAssetValue' },
      {
        method: 'delete',
        path: '/:id/value/:year/:month',
        handlerName: 'deleteAssetValueSnapshot',
      },
      {
        method: 'post',
        path: '/:id/cash-valuation/preview',
        handlerName: 'getCashValuationPreview',
      },
      { method: 'post', path: '/:id/cash-valuation/apply', handlerName: 'applyCashValuation' },
      {
        method: 'post',
        path: '/:id/value/:year/:month/use-calculated',
        handlerName: 'useCalculatedValue',
      },
      {
        method: 'post',
        path: '/:id/market-valuation/preview',
        handlerName: 'getMarketValuationPreview',
      },
      {
        method: 'post',
        path: '/:id/market-valuation/apply',
        handlerName: 'applyMarketValuation',
      },
      { method: 'post', path: '/:id/market-split/dismiss', handlerName: 'dismissMarketSplit' },
      { method: 'get', path: '/market/status', handlerName: 'getMarketStatus' },
      { method: 'get', path: '/market/search', handlerName: 'searchMarketSymbols' },
      { method: 'get', path: '/market/quote', handlerName: 'getMarketQuote' },
      { method: 'get', path: '/summary', handlerName: 'getAllAssetsSummaryForUser' },
      { method: 'get', path: '/stats', handlerName: 'getAssetStatsForUser' },
      { method: 'post', path: '/recalculate', handlerName: 'recalculateAllAssetsForUser' },
    ],
  },
  {
    tag: 'Invest Transactions',
    basePath: '/invest/trx',
    controller: InvestTransactionsController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/investTransactionsController', import.meta.url)
      .href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllTransactionsForUser' },
      { method: 'get', path: '/filteredByPage/:page', handlerName: 'getFilteredTrxByPage' },
      { method: 'post', path: '/', handlerName: 'createTransaction' },
      { method: 'delete', path: '/:id', handlerName: 'deleteTransaction' },
      { method: 'put', path: '/:id', handlerName: 'updateTransaction' },
    ],
  },
  {
    tag: 'Invest Reports',
    basePath: '/invest/reports',
    controller: InvestReportsController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/investReportsController', import.meta.url)
      .href,
    routes: [{ method: 'get', path: '/annual/:year', handlerName: 'getAnnualReport' }],
  },
  {
    tag: 'Tags',
    basePath: '/tags',
    controller: TagController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/tagController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/filteredByPage/:page', handlerName: 'getAllTagsForUser' },
      { method: 'post', path: '/', handlerName: 'createTag' },
      { method: 'delete', path: '/:id', handlerName: 'deleteTag' },
      { method: 'put', path: '/:id', handlerName: 'updateTag' },
    ],
  },
  {
    tag: 'Goals',
    basePath: '/goals',
    controller: GoalController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/goalController', import.meta.url).href,
    routes: [
      { method: 'get', path: '/', handlerName: 'getAllGoalsForUser' },
      { method: 'post', path: '/', handlerName: 'createGoal' },
      { method: 'put', path: '/:id', handlerName: 'updateGoal' },
      { method: 'delete', path: '/:id', handlerName: 'deleteGoal' },
    ],
  },
  {
    tag: 'MCP',
    basePath: '/user/mcp-status',
    controller: McpController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/mcpController', import.meta.url).href,
    // Always registered: tells the web app whether MCP is on, off or not set up yet
    routes: [{ method: 'get', path: '/', handlerName: 'getMcpServerStatus' }],
  },
  {
    tag: 'MCP',
    basePath: '/user/mcp',
    controller: McpController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/mcpController', import.meta.url).href,
    isEnabled: isMcpEnabled,
    routes: [
      { method: 'get', path: '/', handlerName: 'getMcpSettings' },
      { method: 'put', path: '/', handlerName: 'setMcpEnabled' },
      { method: 'put', path: '/grants/:id', handlerName: 'updateGrant' },
      { method: 'delete', path: '/grants/:id', handlerName: 'revokeGrant' },
      { method: 'post', path: '/tokens', handlerName: 'createToken' },
      { method: 'post', path: '/oauth/describe', handlerName: 'describeAuthorization' },
      { method: 'post', path: '/oauth/approve', handlerName: 'approveAuthorization' },
      { method: 'post', path: '/oauth/deny', handlerName: 'denyAuthorization' },
    ],
  },
  {
    tag: 'Setup',
    basePath: '/setup',
    controller: SetupController as ControllerModule,
    controllerSourceBaseUrl: new URL('../controllers/setupController', import.meta.url).href,
    routes: [{ method: 'post', path: '/init', handlerName: 'initInstance' }],
  },
];

export const registerRoutes = (app: Express) => {
  for (const group of routeGroups) {
    if (group.isEnabled && !group.isEnabled()) continue;
    const router = express.Router();

    for (const route of group.routes) {
      const handler = group.controller[route.handlerName];

      if (typeof handler !== 'function') {
        throw new Error(
          `Route handler "${route.handlerName}" was not found for controller tag "${group.tag}".`
        );
      }

      router[route.method](route.path, handler);
    }

    app.use(group.basePath, router);
  }
};
