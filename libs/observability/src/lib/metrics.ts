import {
  Controller,
  Get,
  Header,
  Injectable,
  MiddlewareConsumer,
  Module,
  NestMiddleware,
} from '@nestjs/common';
import { Public } from '@device-management-platform/auth';
import type { NextFunction, Request, Response } from 'express';
import { Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * The service's Prometheus metrics, served at /metrics. Add service metrics with
 * `new Counter({ ..., registers: [metricsRegistry] })`.
 */
export const metricsRegistry = new Registry();

/** Same name, unit and labels as device-api's (Spring), so one dashboard query covers all. */
const httpRequests = new Histogram({
  name: 'http_server_requests_seconds',
  help: 'HTTP requests handled, by route pattern',
  labelNames: ['method', 'uri', 'status', 'outcome'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

const UNMEASURED = new Set(['/metrics', '/health']);

function outcome(status: number): string {
  if (status >= 500) return 'SERVER_ERROR';
  if (status >= 400) return 'CLIENT_ERROR';
  if (status >= 300) return 'REDIRECTION';
  return 'SUCCESS';
}

/**
 * Times every request. The uri label is the route pattern (/api/v1/campaigns/:id), never the
 * raw path, so IDs do not create a series each; unmatched requests count as UNKNOWN.
 */
@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const path = request.originalUrl.split('?')[0];
    if (UNMEASURED.has(path)) {
      next();
      return;
    }
    const stop = httpRequests.startTimer();
    response.once('finish', () => {
      const route = (request as Request & { route?: { path?: string } }).route?.path;
      const uri = typeof route === 'string' ? `${request.baseUrl}${route}` : 'UNKNOWN';
      stop({
        method: request.method,
        uri,
        status: String(response.statusCode),
        outcome: outcome(response.statusCode),
      });
    });
    next();
  }
}

@Controller()
export class MetricsController {
  /** Not routed by Caddy, so only Prometheus (inside the network) reaches it. */
  @Public()
  @Get('metrics')
  @Header('Content-Type', metricsRegistry.contentType)
  metrics(): Promise<string> {
    return metricsRegistry.metrics();
  }
}

let defaultsCollected = false;

/**
 * Serves /metrics with Node.js process metrics and HTTP request timings, all labelled with the
 * application name (like device-api's). Exclude 'metrics' from the global route prefix.
 */
@Module({ controllers: [MetricsController], providers: [HttpMetricsMiddleware] })
export class MetricsModule {
  static application = process.env['OTEL_SERVICE_NAME'] ?? 'node-service';

  static forApplication(application: string): typeof MetricsModule {
    MetricsModule.application = application;
    metricsRegistry.setDefaultLabels({ application });
    if (!defaultsCollected) {
      collectDefaultMetrics({ register: metricsRegistry });
      defaultsCollected = true;
    }
    return MetricsModule;
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(HttpMetricsMiddleware).forRoutes('*');
  }
}
