import './config';
import { HoneycombSDK } from '@honeycombio/opentelemetry-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';

// Uses environment variables named HONEYCOMB_API_KEY and OTEL_SERVICE_NAME.
// Tracing is skipped when no API key is set.
if (process.env.HONEYCOMB_API_KEY) {
  const sdk = new HoneycombSDK({
    instrumentations: [
      getNodeAutoInstrumentations({
        // fs instrumentation is noisy and expensive during startup
        '@opentelemetry/instrumentation-fs': {
          enabled: false,
        },
      }),
    ],
  });
  sdk.start();
}
