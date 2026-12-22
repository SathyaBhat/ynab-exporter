# ynab-exporter

Writes daily history of a [YNAB](https://www.ynab.com) budget to InfluxDB 3: balance per account, net worth, mortgage and loan progress, and monthly budget and category figures. A Grafana dashboard is in [`grafana/ynab-net-worth.json`](grafana/ynab-net-worth.json).

## How it works

- **On start** it fetches the whole budget once and writes every day from the budget's first transaction to today.
- **Every 6 hours** (`REFRESH_CRON`) it asks YNAB only for what changed since the last fetch (`last_knowledge_of_server`). That includes edits to old transactions and deletions. For each account with changes it rewrites the days from the earliest changed date, and net worth from the same date. A point with the same table, tags and timestamp replaces the old one.
- **Once a week** (`FULL_RESYNC_HOURS`) it fetches the whole budget again, as a safety net. A restart does the same.
- **Unapproved transactions are left out.** Uncleared ones count, because YNAB gives no way to clear the loan side of a transfer.
- **Loan interest.** For some loans YNAB posts monthly interest as transactions; for others it only shows "Interest Charges This Month, Estimated" in the app, which is in the balance but not in the API. The exporter rebuilds that estimate (balance at the start of each month × the rate in force ÷ 12), and books what's still different from YNAB's balance (this month's interest) on the 1st of the current month, so history ends at YNAB's balance.

Needs InfluxDB 3.11.4 or later. Earlier versions can keep the old value when a point is overwritten ([influxdb#27548](https://github.com/influxdata/influxdb/issues/27548)).

## Tables

All amounts are in the budget's currency (YNAB milliunits ÷ 1000). Timestamps are UTC midnight of each day or month.

| Table | Tags | Fields |
|---|---|---|
| `account_balance` | `account_id` | `balance`, `name`, `type`, `class` (`asset`/`liability`), `on_budget`, `closed`, `deleted` |
| `net_worth` | `budget` | `assets`, `liabilities` (positive), `net_worth` |
| `loan` | `account_id` | `owed`, `original_owed`, `principal_paid`, `payments_total`, `interest_total`, `rate_percent`, `minimum_payment`, `progress_percent`, `name`, `type`, `closed`, `deleted` |
| `budget_month` | `budget` | `income`, `budgeted`, `activity`, `to_be_budgeted`, `age_of_money`, `deleted` |
| `category_month` | `category_id` | `name`, `group`, `budgeted`, `activity`, `balance`, `hidden`, `deleted` |
| `sync` | `budget` | `success`, `mode` (`full`/`delta`/`failed`), `duration_ms`, `points`, `balance_mismatches` |

`original_owed` is YNAB's original balance when the account has one, otherwise the starting balance plus any later balance adjustments (not interest), so `principal_paid` = `payments_total` − `interest_total`. `balance_mismatches` counts accounts whose rebuilt history doesn't end at YNAB's balance; it should be 0.

## Configuration

See [`.env.example`](.env.example).

| Variable | Default | |
|---|---|---|
| `YNAB_TOKEN` | | [Personal access token](https://app.ynab.com/settings/developer) |
| `BUDGET_ID` | | Budget to export |
| `INFLUXDB_HOST` | `http://influxdb:8181` | |
| `INFLUXDB_TOKEN` | | Token with write access to the database |
| `INFLUXDB_DATABASE` | `ynab` | |
| `TZ` | | Time zone for "today", e.g. `Australia/Sydney` |
| `REFRESH_CRON` | `0 */6 * * *` | |
| `FULL_RESYNC_HOURS` | `168` | |
| `LOG_LEVEL` | `info` | |
| `HONEYCOMB_API_KEY`, `OTEL_SERVICE_NAME` | | Optional tracing; off without a key |

## Running

```bash
cp .env.example .env   # fill in the values
docker compose up -d --build
```

The compose file joins the external `dokploy-network` so it can reach an `influxdb` container there. Locally: `npm ci && npm run build && node dist/index.js`.

## Grafana

Add an InfluxDB data source with query language **SQL**, URL `http://influxdb:8181`, database `ynab` and a token with read access, then import `grafana/ynab-net-worth.json` and pick that data source.
