import log from 'loglevel';
import { Account, API, BudgetDetail, Category, MonthDetail, TransactionSummary } from 'ynab';
import { Config } from './config';
import { minDate, monthStart, today, toEpochSeconds } from './dates';
import { InfluxWriter, Point } from './influx';
import { accountSeries, AccountSeries, isLiability, isLoan, netWorthSeries, units } from './model';

/**
 * Keeps an in-memory copy of the budget and writes daily history to InfluxDB.
 *
 * The first run (and one every FULL_RESYNC_HOURS) fetches the whole budget and writes
 * all history. Later runs pass last_knowledge_of_server, so YNAB returns only what
 * changed: edited, added or deleted transactions (at any date), changed accounts,
 * months and categories. Each run rewrites points from the earliest date a change
 * affects, plus the days since the last run. A point with the same table, tags and
 * time replaces the old one in InfluxDB, so rewriting is safe.
 */
export class BudgetSync {
  private client: API;
  private writer: InfluxWriter;
  private budgetName = '';
  private accounts = new Map<string, Account>();
  private transactions = new Map<string, TransactionSummary>();
  private months = new Map<string, MonthDetail>();
  private categoryGroups = new Map<string, string>(); // id -> name
  private serverKnowledge: number | undefined;
  private lastFullSync = 0;
  private lastRunDate: string | undefined;
  private running = false;

  constructor(private config: Config) {
    this.client = new API(config.ynabToken);
    this.writer = new InfluxWriter(config.influxHost, config.influxToken, config.influxDatabase);
  }

  /** Runs one sync; overlapping calls are skipped. Records the outcome in InfluxDB. */
  async run(): Promise<void> {
    if (this.running) {
      log.warn('Previous sync still running, skipping this one');
      return;
    }
    this.running = true;
    const started = Date.now();
    try {
      const stats = await this.sync();
      log.info(`Sync done in ${Date.now() - started} ms: ${stats.mode}, ${stats.changedTransactions} changed transactions, ${stats.points} points written`);
      await this.writeSyncStatus(true, started, stats.mode, stats.points, stats.mismatched);
    } catch (error) {
      log.error('Sync failed:', error);
      // A half-applied change must not be mistaken for a synced state.
      this.serverKnowledge = undefined;
      await this.writeSyncStatus(false, started, 'failed', 0, 0).catch(e => log.error('Could not record sync failure:', e));
    } finally {
      this.running = false;
    }
  }

  private async sync() {
    const runDate = today();
    const full = this.serverKnowledge === undefined || Date.now() - this.lastFullSync > this.config.fullResyncHours * 3600_000;
    const response = await this.client.budgets.getBudgetById(this.config.budgetId, full ? undefined : this.serverKnowledge);
    const budget = response.data.budget;

    if (full) {
      this.accounts.clear();
      this.transactions.clear();
      this.months.clear();
      this.categoryGroups.clear();
      this.lastFullSync = Date.now();
    }
    this.budgetName = budget.name;
    const changes = this.applyChanges(budget, full);
    this.serverKnowledge = response.data.server_knowledge;

    // Days since the last run need writing too (new day, accrued interest).
    const since = full ? undefined : this.lastRunDate;
    const series = this.buildSeries(runDate);
    const points: Point[] = [];
    let netWorthFrom: string | undefined = full ? '0000-00-00' : since;
    let mismatched = 0;

    for (const s of series) {
      const id = s.account.id;
      let from = full || changes.accountsRewrite.has(id) ? '0000-00-00' : minDate(changes.accountFrom.get(id), since);
      // Loan interest for the current month is re-estimated every run.
      if (isLoan(s.account)) from = minDate(from, monthStart(runDate));
      if (from === undefined) continue;
      netWorthFrom = minDate(netWorthFrom, from);
      points.push(...this.accountPoints(s, from));
      if (this.balanceMismatch(s)) mismatched++;
    }
    if (netWorthFrom !== undefined) points.push(...this.netWorthPoints(series, netWorthFrom, runDate));
    points.push(...this.categoryPoints(full || changes.categoriesRewrite ? undefined : changes.months));

    await this.writer.write(points);
    this.lastRunDate = runDate;
    return { mode: full ? 'full' : 'delta', changedTransactions: changes.transactionCount, points: points.length, mismatched };
  }

  /** Merges a full or delta budget into the cache and works out what must be rewritten. */
  private applyChanges(budget: BudgetDetail, full: boolean) {
    const accountFrom = new Map<string, string>();
    const accountsRewrite = new Set<string>();
    const mark = (accountId: string, date: string) => accountFrom.set(accountId, minDate(accountFrom.get(accountId), date)!);

    for (const a of budget.accounts ?? []) {
      // Accounts come back whenever their balance changes. Only a change to what old
      // points carry or are computed from (name, type, closed, deleted, loan terms)
      // rewrites the whole series.
      const previous = this.accounts.get(a.id);
      if (!full && (!previous || accountShape(previous) !== accountShape(a))) accountsRewrite.add(a.id);
      this.accounts.set(a.id, a);
    }

    const changed = budget.transactions ?? [];
    for (const t of changed) {
      const previous = this.transactions.get(t.id);
      if (previous) mark(previous.account_id, previous.date);
      mark(t.account_id, t.date);
      if (t.deleted) this.transactions.delete(t.id);
      else this.transactions.set(t.id, t);
    }

    for (const g of budget.category_groups ?? []) this.categoryGroups.set(g.id, g.name);
    const months = new Set<string>();
    let categoriesRewrite = (budget.categories ?? []).length > 0 && !full;
    for (const m of budget.months ?? []) {
      months.add(m.month);
      const cached = this.months.get(m.month);
      if (!cached || full) {
        this.months.set(m.month, m);
        continue;
      }
      // A delta month lists only the categories that changed in it.
      const byId = new Map(cached.categories.map(c => [c.id, c]));
      for (const c of m.categories) byId.set(c.id, c);
      this.months.set(m.month, { ...m, categories: [...byId.values()] });
    }
    if ((budget.category_groups ?? []).length > 0 && !full) categoriesRewrite = true;

    return { accountFrom, accountsRewrite, months, categoriesRewrite, transactionCount: changed.length };
  }

  private buildSeries(runDate: string): AccountSeries[] {
    const byAccount = new Map<string, TransactionSummary[]>();
    for (const t of this.transactions.values()) {
      const list = byAccount.get(t.account_id) ?? [];
      list.push(t);
      byAccount.set(t.account_id, list);
    }
    return [...this.accounts.values()].map(a => accountSeries(a, byAccount.get(a.id) ?? [], runDate));
  }

  /** Logs when a rebuilt balance does not end at YNAB's balance (beyond rounding). */
  private balanceMismatch(s: AccountSeries): boolean {
    if (s.account.deleted || s.account.closed) return false;
    const last = s.days[s.days.length - 1];
    const ours = last?.balance ?? 0;
    // Unapproved transactions are left out on purpose.
    const unapproved = [...this.transactions.values()]
      .filter(t => t.account_id === s.account.id && !t.approved && !t.deleted)
      .reduce((sum, t) => sum + t.amount, 0);
    const diff = s.account.balance - unapproved - ours;
    if (Math.abs(diff) > 50) {
      log.warn(`Account ${s.account.id} (${s.account.type}) history ends ${units(diff).toFixed(2)} away from YNAB's balance`);
      return true;
    }
    return false;
  }

  private accountPoints(s: AccountSeries, from: string): Point[] {
    const a = s.account;
    const tags = { account_id: a.id };
    const meta = {
      name: a.name,
      type: a.type,
      class: isLiability(a) ? 'liability' : 'asset',
      on_budget: a.on_budget,
      closed: a.closed,
      deleted: a.deleted,
    };
    const points: Point[] = s.days
      .filter(d => d.date >= from)
      .map(d => ({ measurement: 'account_balance', tags, fields: { ...meta, balance: units(d.balance) }, time: toEpochSeconds(d.date) }));
    for (const l of s.loan ?? []) {
      if (l.date < from) continue;
      points.push({
        measurement: 'loan',
        tags,
        fields: {
          name: a.name,
          type: a.type,
          closed: a.closed,
          deleted: a.deleted,
          owed: units(l.owed),
          original_owed: units(l.originalOwed),
          principal_paid: units(l.originalOwed - l.owed),
          payments_total: units(l.paymentsTotal),
          interest_total: units(l.interestTotal),
          rate_percent: l.ratePercent,
          minimum_payment: l.minimumPayment === undefined ? undefined : units(l.minimumPayment),
          progress_percent: l.originalOwed > 0 ? (100 * (l.originalOwed - l.owed)) / l.originalOwed : undefined,
        },
        time: toEpochSeconds(l.date),
      });
    }
    return points;
  }

  private netWorthPoints(series: AccountSeries[], from: string, runDate: string): Point[] {
    return netWorthSeries(series, runDate)
      .filter(d => d.date >= from)
      .map(d => ({
        measurement: 'net_worth',
        tags: { budget: this.budgetName },
        fields: { assets: units(d.assets), liabilities: units(d.liabilities), net_worth: units(d.assets - d.liabilities) },
        time: toEpochSeconds(d.date),
      }));
  }

  /** Category figures per budget month. With `only`, writes just those months. */
  private categoryPoints(only?: Set<string>): Point[] {
    const points: Point[] = [];
    for (const m of this.months.values()) {
      if (only && !only.has(m.month)) continue;
      const time = toEpochSeconds(m.month);
      points.push({
        measurement: 'budget_month',
        tags: { budget: this.budgetName },
        fields: {
          income: units(m.income),
          budgeted: units(m.budgeted),
          activity: units(m.activity),
          to_be_budgeted: units(m.to_be_budgeted),
          age_of_money: m.age_of_money ?? undefined,
          deleted: m.deleted,
        },
        time,
      });
      for (const c of m.categories) points.push(this.categoryPoint(c, time));
    }
    return points;
  }

  private categoryPoint(c: Category, time: number): Point {
    return {
      measurement: 'category_month',
      tags: { category_id: c.id },
      fields: {
        name: c.name,
        group: this.categoryGroups.get(c.category_group_id) ?? c.category_group_name ?? '',
        budgeted: units(c.budgeted),
        activity: units(c.activity),
        balance: units(c.balance),
        hidden: c.hidden,
        deleted: c.deleted,
      },
      time,
    };
  }

  private async writeSyncStatus(success: boolean, started: number, mode: string, points: number, mismatched: number) {
    await this.writer.write([{
      measurement: 'sync',
      tags: { budget: this.budgetName || 'unknown' },
      fields: { success, mode, duration_ms: Date.now() - started, points, balance_mismatches: mismatched },
      time: Math.floor(Date.now() / 1000),
    }]);
  }
}

function accountShape(a: Account): string {
  return JSON.stringify([
    a.name, a.type, a.closed, a.deleted, a.on_budget,
    a.debt_original_balance, a.debt_interest_rates, a.debt_minimum_payments,
  ]);
}
