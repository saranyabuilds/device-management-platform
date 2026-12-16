# observability

Tracing and Prometheus metrics for the NestJS services (firmware-api, telemetry-api), matching
what device-api gets from Spring Boot.

- `startTracing(serviceName)`: OpenTelemetry traces of HTTP requests, Nest handlers and pg queries,
  sent over OTLP to Jaeger. Import it before anything else in `main.ts` (see the services'
  `instrumentation.ts`). Settings: `TRACING_ENABLED`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`,
  `TRACING_SAMPLING_PROBABILITY`, `OTEL_SERVICE_NAME`.
- `MetricsModule.forApplication(name)`: serves `/metrics` (exclude it from the global prefix) with
  Node.js process metrics and `http_server_requests_seconds`, a histogram with the same name and
  labels as device-api's. Register service metrics in `metricsRegistry`.

Run `nx test observability` to execute the unit tests.
