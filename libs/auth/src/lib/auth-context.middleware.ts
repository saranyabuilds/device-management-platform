import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import {
  AccessTokenSettings,
  accessTokenSettingsFromEnv,
  AuthenticatedUser,
  InvalidAccessTokenError,
  verifyAccessToken,
} from './access-token';
import { requestContext } from './request-context';

/**
 * Reads the device-api access token, when a request carries one, so actions are recorded against
 * the real user. A request with a bad or expired token is refused with 401, which makes the
 * portal renew its session and retry. A request without a token is passed on with no user, and
 * AccessGuard refuses it unless the route is @Public().
 */
@Injectable()
export class AuthContextMiddleware implements NestMiddleware {
  private readonly logger = new Logger(AuthContextMiddleware.name);
  private readonly settings: AccessTokenSettings = accessTokenSettingsFromEnv();

  use(req: Request, res: Response, next: NextFunction): void {
    let user: AuthenticatedUser | null = null;
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      try {
        user = verifyAccessToken(header.slice('Bearer '.length).trim(), this.settings);
      } catch (error) {
        if (!(error instanceof InvalidAccessTokenError)) throw error;
        this.logger.warn(`Rejected access token: ${error.message}`);
        res.status(401).json({ statusCode: 401, message: 'Invalid or expired access token' });
        return;
      }
    }
    requestContext.run({ user, ipAddress: clientAddress(req) }, next);
  }
}

/** Caddy replaces X-Forwarded-For with the client's address, so the first entry is the client. */
function clientAddress(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return first || req.socket?.remoteAddress || null;
}
