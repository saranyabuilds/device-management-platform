import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AccessGuard } from './access.guard';
import { AuthContextMiddleware } from './auth-context.middleware';

/**
 * Import once in a service's root module. Every route then reads the device-api access token
 * (AuthContextMiddleware) and is checked by AccessGuard: signed in unless @Public(), plus any
 * @RequirePermission().
 */
@Module({
  providers: [{ provide: APP_GUARD, useClass: AccessGuard }],
})
export class AccessControlModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(AuthContextMiddleware).forRoutes('*');
  }
}
