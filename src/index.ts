import './config';
import './tracing';
import 'source-map-support/register';
import { CronJob } from 'cron';
import log, { LogLevelDesc } from 'loglevel';
import { loadConfig } from './config';
import { BudgetSync } from './sync';

async function main() {
  const config = loadConfig();
  const sync = new BudgetSync(config);

  log.info(`Writing to InfluxDB database "${config.influxDatabase}" at ${config.influxHost}, schedule "${config.refreshCron}"`);
  const job = new CronJob({
    cronTime: config.refreshCron,
    onTick: () => sync.run(),
    start: true,
    runOnInit: true,
  });

  const stop = (signal: string) => {
    log.info(`Received ${signal}, stopping`);
    job.stop();
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

process.on('unhandledRejection', error => log.error('Unhandled rejection:', error));

log.setLevel((process.env.LOG_LEVEL as LogLevelDesc) || 'info');
log.info('Starting YNAB Exporter');
main().catch(error => {
  log.error('Could not start:', error);
  process.exit(1);
});
