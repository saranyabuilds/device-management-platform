// Loaded first by main.ts: tracing must be set up before HTTP, Express and pg are imported.
import { startTracing } from '@device-management-platform/observability';

startTracing('telemetry-api');
