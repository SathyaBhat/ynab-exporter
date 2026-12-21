// Imported first by every entry point so environment variables from .env are
// loaded before any other module (notably tracing) reads process.env.
import dotenv from 'dotenv';

dotenv.config();

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

export function loadConfig() {
  return {
    ynabToken: required('YNAB_TOKEN'),
    budgetId: required('BUDGET_ID'),
    influxHost: (process.env.INFLUXDB_HOST || 'http://influxdb:8181').replace(/\/+$/, ''),
    influxToken: required('INFLUXDB_TOKEN'),
    influxDatabase: process.env.INFLUXDB_DATABASE || 'ynab',
    refreshCron: process.env.REFRESH_CRON || '0 */6 * * *',
    // A full budget fetch replaces the change-only fetch this often, as a safety net.
    fullResyncHours: intFromEnv('FULL_RESYNC_HOURS', 168, 1, 24 * 90),
  };
}

export type Config = ReturnType<typeof loadConfig>;
