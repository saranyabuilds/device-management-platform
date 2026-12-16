import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { NestInstrumentation } from '@opentelemetry/instrumentation-nestjs-core';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

/** Requests that would only add noise to the traces: probes and scrapes. */
const UNTRACED_PATHS = new Set(['/health', '/metrics']);

/**
 * Sends traces of incoming HTTP requests, the handlers they reach and their database queries to
 * Jaeger (or any OTLP collector), like device-api does. Call it before anything else is
 * imported, so the HTTP, Express and pg modules are instrumented when they load.
 *
 * Settings, shared with device-api: TRACING_ENABLED (default true),
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT (default http://localhost:4318/v1/traces),
 * TRACING_SAMPLING_PROBABILITY (default 1.0), OTEL_SERVICE_NAME (default the given name).
 */
export function startTracing(serviceName: string): NodeSDK | null {
  if ((process.env['TRACING_ENABLED'] ?? 'true').toLowerCase() === 'false') return null;

  // The SDK samples by OTEL_TRACES_SAMPLER; take device-api's setting unless one is given.
  const probability = Number(process.env['TRACING_SAMPLING_PROBABILITY'] ?? 1);
  process.env['OTEL_TRACES_SAMPLER'] ??= 'parentbased_traceidratio';
  process.env['OTEL_TRACES_SAMPLER_ARG'] ??= String(Number.isFinite(probability) ? probability : 1);
  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: process.env['OTEL_SERVICE_NAME'] ?? serviceName,
    }),
    traceExporter: new OTLPTraceExporter({
      url: process.env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'] ?? 'http://localhost:4318/v1/traces',
    }),
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) =>
          UNTRACED_PATHS.has((request.url ?? '').split('?')[0]),
      }),
      new ExpressInstrumentation(),
      new NestInstrumentation(),
      new PgInstrumentation(),
    ],
  });
  sdk.start();
  // Send the last spans on shutdown. A signal listener replaces Node's default exit, so exit here.
  const stop = (signal: NodeJS.Signals) => {
    const timeout = setTimeout(() => process.exit(signalExitCode(signal)), 3_000);
    void sdk
      .shutdown()
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(timeout);
        process.exit(signalExitCode(signal));
      });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return sdk;
}

function signalExitCode(signal: NodeJS.Signals): number {
  return signal === 'SIGINT' ? 130 : 143;
}
