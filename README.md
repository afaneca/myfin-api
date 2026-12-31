[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg?style=flat-square&logo=license)](https://www.gnu.org/licenses/gpl-3.0)
[![GitHub release (latest by date including pre-releases)](https://img.shields.io/github/v/release/afaneca/myfin-api?include_prereleases&style=flat-square&logo=github)](https://github.com/afaneca/myfin-api/releases)
[![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=fff&style=flat-square)](https://github.com/afaneca/myfin-api/pkgs/container/myfin-api)

🖥️ ***The WEB app project is available [here](https://github.com/aFaneca/myfin/).*** 🖥️

📱 ***The android mobile app project is available [here](https://github.com/aFaneca/myfin-android/).*** 📱

#  🏦📈💳 MyFin - Personal Finances Platform 

- [About MyFin](#-about-myfin)
  - [Features](#-features)
  - [Roadmap](#%EF%B8%8F-roadmap)
- [Getting Started](#-getting-started)
- [Contributing](#%EF%B8%8F-contributing)

# ⚡ About MyFin

MyFin originated as my own passion project in 2020. At that point, I'd already tried a bunch of other FPM's, but all of
them lacked in at least one of the following points:

- They were not user-friendly
- Their features lacked a full-fledged budgeting tool
- I was never in control of my own data

MyFin is my <u>attempt</u> to solve all of these issues. It has helped me manage my finances for a while now and I hope
it can be useful for you as well.

<p align="center">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/1.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/2.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/3.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/4.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/13.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/14.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/16.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/17.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/18.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/19.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/20.PNG" alt="MyFin" width="400">
  <img src="https://raw.githubusercontent.com/afaneca/myfin/master/screenshots/15.PNG" alt="MyFin" width="400">
</p>

## ✨ Features

Here are the main features of MyFin:

- **Localization (Multilingual support)** - Native full support to both english and portuguese
- **Transactions** - You can add transactions manually or import them in batches from the clipboard (from a .csv file or
  directly from your bank's homebanking solution)
- **Split Transactions** - Easily split an already added transaction into two different ones, all with a few clicks
- **Accounts** - You can track all of your accounts, including their transactions and balances
- **Categories & Entities** - You can create as many of these as you want to better segment your income and spending
- **Rules & Auto-categorization** - With rules, you can make your transactions importing smarter and faster, by allowing
  MyFin to automatically categorize some of your imported transactions, based on your specifications
- **Budgets** - Taking a Boonzi-style approach to budgeting, our budget tool allows you to budget for your future, month
  by month
- **Stats** - this one's for the data nerds. Here you have an overview of your patrimony's evolution across each month
  and get a forecast of your financial future for the years to come
- **Account Management** - Change your password, etc...
- **Investing** - keeping track of your investments (currently in beta!)
- **Theming** - multiple (white & dark) themes to choose from!

## 🛣️ Roadmap

Here's some of the features currently in development or planned for the near future:

- **Goals** - Record and keep track of your goals to keep yourself motivated at all times
- **Better Account Management** - allowing the user to change its data (email, profile photo...)
- **Better Stats** - add more complex & interesting stats
- & much more...

# 🔰 Getting Started

This project relies on NodeJS's Express framework for its backend and there's where most of the initial setup will take place
if you want to deploy this solution to your own server.

[Here](https://github.com/afaneca/myfin-api/wiki/Getting-started) you can find the full documentation on the
first steps to get started.

# 🤖 MCP server

MyFin includes an [MCP](https://modelcontextprotocol.io) server at `/mcp`, so AI apps such as Claude, ChatGPT or your own
agents can read your MyFin data and, when you allow it, make changes. It uses the Streamable HTTP transport and the standard MCP sign-in (OAuth 2.1):
the app opens the MyFin web app, you sign in and approve it, and it never sees your password.

MCP is off for each user until they turn it on in **Profile > MCP**, where they can also see and revoke connected apps,
switch an app between full and read-only access, and create manual tokens for scripts that can't do OAuth.

The full guide (setup, connecting apps, every tool and troubleshooting) is in the
[MyFin wiki](http://go.myfinbudget.com/wiki-mcp).

| Env var          | Default                     | Meaning                                                                                                                     |
|------------------|-----------------------------|-----------------------------------------------------------------------------------------------------------------------------|
| `MCP_ENABLED`    | `true`                      | Set to `false` to turn MCP off for every user: `/mcp`, `/oauth/*`, `/.well-known/*` and the Profile MCP section go away.     |
| `MCP_PUBLIC_URL` | none, needed for MCP        | Public address of this API as apps see it, e.g. `https://api.example.com`. It is the token issuer, and `<MCP_PUBLIC_URL>/mcp` is the address apps connect to. |
| `MYFIN_WEB_URL`  | none, needed for MCP        | Public address of the MyFin web app, e.g. `https://myfin.example.com`, where you approve apps.                              |
| `MCP_ALLOWED_ORIGINS` | none                   | Extra browser origins allowed to call `/mcp`, comma-separated, e.g. `http://localhost:6274` for the MCP Inspector. Browser requests from any other origin than the web app and the API get `403`; apps that send no `Origin` header (desktop, mobile and command-line apps) aren't affected. |

If either URL is unset, MCP stays off for every user and the API logs a warning at startup naming the missing
variable, so existing installs keep working after an upgrade. Profile then shows a note that MCP isn't set up yet,
with a link to the setup guide (with `MCP_ENABLED=false` the section is hidden instead). A URL that is set but
invalid stops the API from starting.

## Market prices

ETFs, stocks, crypto, index funds and investment funds can be set to **Market price**: their value
each month is the units held × the month's last closing price on Yahoo Finance. Prices are public,
so they are stored once per symbol for the whole server (`market_prices`, `market_splits`) and the
nightly job (22:30 server time) fetches each symbol in use once, about one request a second.
Only symbols are sent to Yahoo Finance, never user data. Only listings in the user's main
currency can be picked.

| Env var               | Default | Meaning                                                                    |
|-----------------------|---------|----------------------------------------------------------------------------|
| `MARKET_DATA_ENABLED` | `true`  | Set to `false` to turn market prices off for every user: the option is hidden and nothing is fetched. |

The Yahoo requests are all in `src/services/marketData/yahooProvider.ts`. Another source can be
added by implementing the `MarketDataProvider` interface in `src/services/marketData/types.ts`.

## Tools

Every connection can use the read tools. The write tools are only offered to connections with full access (the
**Allow changes** box when approving an app, or the Full / Read only switch in Profile); a read-only connection that
calls one gets `403 insufficient_scope`. Tools run the same code as the REST API, so its validation and ownership
checks apply, and amounts are decimals in the user's currency.

| Read tools                        | Returns                                                                    |
|-----------------------------------|----------------------------------------------------------------------------|
| `get_overview`                    | Net worth, this month's income and expenses, the last 6 months, counts     |
| `list_accounts`                   | Accounts with type, status and balance                                     |
| `list_categories_entities_tags`   | Every category, entity and tag with its id                                 |
| `search_transactions`             | Transactions matching a text, optionally in one month                      |
| `get_category_month_transactions` | Transactions of one category in one month                                  |
| `list_budgets`                    | Monthly budgets with planned and actual totals                             |
| `get_budget`                      | One month's budget by category, with each category's breakdown items       |
| `get_year_planner`                | Year planner: planned vs actual per category, margins, routes and moves    |
| `get_month_breakdown`             | Income and expenses of one month by category                               |
| `get_category_trend`              | Monthly totals of one category, entity or tag                              |
| `get_yearly_totals`               | One year's income and expenses per category, entity and tag                |
| `get_net_worth`                   | Month-end balances over time and projected balances                        |
| `get_investments`                 | Assets, values and returns                                                 |
| `search_investment_transactions`  | Buys, sells, income and costs, optionally of one asset or matching a text  |
| `list_goals`                      | Savings goals and their progress                                           |
| `suggest_category`                | Category, entity and accounts the rules would assign to a transaction     |

| Write tools              | Changes                                                                                      |
|--------------------------|----------------------------------------------------------------------------------------------|
| `create_transaction`     | Adds one expense, income or transfer                                                         |
| `update_transaction`     | Changes fields of one transaction                                                            |
| `delete_transaction`     | Deletes one transaction and returns what was deleted                                         |
| `create_category`        | Adds one category                                                                            |
| `create_entity`          | Adds one entity (payee or payer)                                                             |
| `create_tag`             | Adds one tag                                                                                 |
| `set_budget_values`      | Sets planned expenses or income of categories in one open budget, as amounts or breakdowns   |
| `set_year_plan_category` | Year planner: sets one category's yearly margin and whether it keeps its surplus             |
| `set_year_plan_route`    | Year planner: adds, changes or removes one surplus route                                     |
| `move_year_plan_money`   | Year planner: moves money from a category's yearly balance to another category or out of it  |
| `update_asset_value`     | Records an investment asset's value for a month                                              |
| `create_investment_transaction` | Adds one buy, sell, income or cost to an asset and recalculates its values             |
| `update_investment_transaction` | Changes fields of one investment transaction, or moves it to another asset             |
| `delete_investment_transaction` | Deletes one investment transaction and returns what was deleted                        |
| `preview_transaction_import` | What importing several rows would create: rules, duplicates, balances. Runs the import and undoes it, so it needs full access |
| `import_transactions`    | Adds up to 100 transactions to one account at once, all or none, skipping likely duplicates |

Write tools change one record per call, except `import_transactions`, which adds up to 100 transactions to one account
in a single database transaction. It's meant for rows an app read from a screenshot or pasted text: the app calls
`preview_transaction_import` first, shows the user what will be added and asks before importing. Like the import in the
web app, it applies the user's rules, and rows that look like a transaction already in MyFin (same amount and account,
within a day and a half) or repeat an earlier row of the same import are skipped, unless the user confirms a row is
different from the transaction it was flagged against. That only covers the flagged transaction, so retrying an import
skips the rows it already saved. Duplicate matching is best effort: in rare cases a retry can still add a row again, and
the result lists every created transaction by id so it can be deleted.
Both tools show each account's balance before and after; given the current balance the banking app shows
(`bank_balance`), they also say whether MyFin's balance after the import matches it and by how much it differs, so the
app can point out transactions that may be missing. Write tools can't delete accounts,
categories, entities, tags, budgets or assets (only single transactions and investment transactions), restore backups, or touch users, logins, backups or setup. The Year planner tools need the Year planner turned on and
keep every other margin, route and move as saved. Each write call is logged (`MCP write: tool=... user=...
connection=... record=...`, without amounts or descriptions) and updates the connection's last used time.

## Connecting

To connect an app, give it `<MCP_PUBLIC_URL>/mcp`:

- **claude.ai and the Claude apps**: Settings > Connectors > Add custom connector. Their connectors call your server from
  the internet, so the API must be reachable over HTTPS.
- **Claude Code**: `claude mcp add --transport http myfin https://api.example.com/mcp`, then `/mcp` to sign in.
- **Scripts and agents without OAuth**: create a manual token in Profile and send it as `Authorization: Bearer <token>`.
- **Testing**: `npx @modelcontextprotocol/inspector`, then connect to `<MCP_PUBLIC_URL>/mcp`.

## Reverse proxies

Behind a reverse proxy, pass `/mcp`, `/oauth/*` and `/.well-known/*` through to the API, and turn off response
buffering for `/mcp` (nginx: `proxy_buffering off;`). If the API is served under a path prefix, apps also look for
`/.well-known/oauth-authorization-server/<prefix>` at the root of the domain.

# 🙋‍♂️ Contributing

This was never meant to be anything other than a little passion project of mine. However, if you're interested in taking
this project and make it your own or add something to it, you're more than welcome to do so. Just get in touch :)
