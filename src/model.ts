import { Account, Category, MonthDetail, TransactionSummary } from 'ynab';
import { addDays, monthStart, nextMonth } from './dates';

const LIABILITY_TYPES = new Set([
  'creditCard', 'lineOfCredit', 'otherLiability', 'mortgage', 'autoLoan',
  'studentLoan', 'personalLoan', 'medicalDebt', 'otherDebt',
]);
// Accounts YNAB applies interest to on its own (loan accounts).
const LOAN_TYPES = new Set(['mortgage', 'autoLoan', 'studentLoan', 'personalLoan', 'medicalDebt', 'otherDebt']);

export const isLiability = (a: Account) => LIABILITY_TYPES.has(a.type);
export const isLoan = (a: Account) => LOAN_TYPES.has(a.type);

/** YNAB amounts are milliunits; Influx gets currency units. */
export const units = (milli: number) => milli / 1000;

/** A balance-changing entry for one account, after filtering. */
interface Entry {
  date: string;
  amount: number;
  kind: 'payment' | 'interest' | 'other';
}

export interface DailyBalance {
  date: string;
  balance: number; // milliunits
}

export interface LoanDay {
  date: string;
  owed: number; // milliunits, positive
  originalOwed: number;
  paymentsTotal: number; // cumulative repayments
  interestTotal: number; // cumulative interest, posted and estimated
  ratePercent: number;
  minimumPayment: number | undefined;
}

/** The value in a YNAB date-keyed map (e.g. debt_interest_rates) in force on a date. */
function valueOn(map: { [date: string]: number } | null | undefined, date: string): number | undefined {
  let value: number | undefined;
  for (const key of Object.keys(map ?? {}).sort()) {
    if (key <= date) value = map![key];
  }
  return value;
}

/** Transactions that count: not deleted and approved. Uncleared ones count, because
 *  YNAB gives no way to clear the loan side of a transfer. */
export function countsTowardsBalance(t: TransactionSummary): boolean {
  return !t.deleted && t.approved;
}

/**
 * YNAB adds monthly interest to loan balances. For some loans it posts it as
 * transactions with debt_transaction_type "interest"; for others it only shows an
 * estimate in the app ("Interest Charges This Month, Estimated") that is in the
 * balance but not in the API's transactions. This rebuilds the estimate:
 * balance at the start of each month x rate in force then / 12, for every month
 * with no posted interest row. Whatever is still different from YNAB's balance
 * (the current month's interest) is booked on the 1st of the current month, so
 * the series ends at YNAB's balance.
 */
function loanEntries(account: Account, txns: TransactionSummary[], today: string): Entry[] {
  const all = txns.filter(t => !t.deleted).sort((a, b) => a.date.localeCompare(b.date));
  if (all.length === 0) return [];
  const postedMonths = new Set(all.filter(t => t.debt_transaction_type === 'interest').map(t => t.date.slice(0, 7)));
  const counted = (t: TransactionSummary): Entry => ({
    date: t.date,
    amount: t.amount,
    kind: t.debt_transaction_type === 'interest' ? 'interest' : t.debt_transaction_type === 'payment' || (t.amount > 0 && t.transfer_account_id) ? 'payment' : 'other',
  });

  const entries: Entry[] = [];
  let modelled = 0; // balance of every non-deleted transaction plus estimates, for the YNAB match
  let i = 0;
  const firstDate = all[0].date;
  const currentMonth = monthStart(today);
  for (let month = monthStart(firstDate); month <= currentMonth; month = nextMonth(month)) {
    if (month > firstDate && month < currentMonth && !postedMonths.has(month.slice(0, 7))) {
      const rate = (valueOn(account.debt_interest_rates, month) ?? 0) / 100000;
      const interest = Math.round((modelled * rate) / 12 / 10) * 10; // to the cent
      if (interest !== 0) {
        entries.push({ date: month, amount: interest, kind: 'interest' });
        modelled += interest;
      }
    }
    const end = nextMonth(month);
    while (i < all.length && all[i].date < end) {
      modelled += all[i].amount;
      if (countsTowardsBalance(all[i])) entries.push(counted(all[i]));
      i++;
    }
  }
  const remainder = account.balance - modelled;
  if (Math.abs(remainder) >= 10) entries.push({ date: currentMonth, amount: remainder, kind: 'interest' });
  return entries.sort((a, b) => a.date.localeCompare(b.date));
}

function plainEntries(txns: TransactionSummary[]): Entry[] {
  return txns
    .filter(countsTowardsBalance)
    .map(t => ({ date: t.date, amount: t.amount, kind: 'other' as const }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export interface AccountSeries {
  account: Account;
  days: DailyBalance[];
  loan?: LoanDay[];
}

/**
 * One point per day from the account's first counted transaction to today. A closed
 * account's series stops at its last transaction.
 */
export function accountSeries(account: Account, txns: TransactionSummary[], today: string): AccountSeries {
  const loan = isLoan(account);
  const entries = loan ? loanEntries(account, txns, today) : plainEntries(txns);
  const result: AccountSeries = { account, days: [], loan: loan ? [] : undefined };
  if (entries.length === 0) return result;

  const last = account.closed ? entries[entries.length - 1].date : today;
  let balance = 0;
  let payments = 0;
  let interest = 0;
  let borrowed = 0; // opening balance and other adjustments, as an amount owed
  let i = 0;
  for (let date = entries[0].date; date <= last; date = addDays(date, 1)) {
    while (i < entries.length && entries[i].date === date) {
      const e = entries[i++];
      balance += e.amount;
      if (e.kind === 'payment') payments += e.amount;
      else if (e.kind === 'interest') interest -= e.amount;
      else borrowed -= e.amount;
    }
    result.days.push({ date, balance });
    if (result.loan) {
      // owed = borrowed - (repayments - interest), so principal paid = borrowed - owed.
      result.loan.push({
        date,
        owed: -balance,
        originalOwed: account.debt_original_balance ? Math.abs(account.debt_original_balance) : borrowed,
        paymentsTotal: payments,
        interestTotal: interest,
        ratePercent: (valueOn(account.debt_interest_rates, date) ?? 0) / 1000,
        minimumPayment: valueOn(account.debt_minimum_payments, date),
      });
    }
  }
  return result;
}

export interface NetWorthDay {
  date: string;
  assets: number;
  liabilities: number; // positive number owed
}

export function netWorthSeries(series: AccountSeries[], today: string): NetWorthDay[] {
  const byDate = new Map<string, NetWorthDay>();
  for (const s of series) {
    if (s.account.deleted) continue;
    const liability = isLiability(s.account);
    for (const d of s.days) {
      let day = byDate.get(d.date);
      if (!day) byDate.set(d.date, (day = { date: d.date, assets: 0, liabilities: 0 }));
      if (liability) day.liabilities -= d.balance;
      else day.assets += d.balance;
    }
  }
  const days = [...byDate.values()].filter(d => d.date <= today).sort((a, b) => a.date.localeCompare(b.date));
  return days;
}

export interface CategoryMonth {
  month: string;
  category: Category;
}

export function categoryMonths(months: MonthDetail[]): CategoryMonth[] {
  return months.flatMap(m => m.categories.map(category => ({ month: m.month, category })));
}
