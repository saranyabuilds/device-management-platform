import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Permission } from './permissions';
import { requestContext } from './request-context';

const PUBLIC_KEY = 'accessPublic';
const PERMISSION_KEY = 'accessPermission';

/**
 * Lets a route be called without signing in. Only for what devices or health checks call: every
 * other route needs a valid device-api access token.
 */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

/** Requires a signed-in user who holds this device-api permission. Method overrides class. */
export const RequirePermission = (permission: Permission) =>
  SetMetadata(PERMISSION_KEY, permission);

/**
 * Deny by default: a route needs a signed-in user unless it is marked @Public(), and the
 * permission named by @RequirePermission() when it has one. The user comes from
 * AuthContextMiddleware, which has already refused bad or expired tokens with 401.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(PUBLIC_KEY, targets)) return true;

    const user = requestContext.current()?.user;
    if (!user) throw new UnauthorizedException('Sign in required');

    const permission = this.reflector.getAllAndOverride<Permission | undefined>(
      PERMISSION_KEY,
      targets,
    );
    if (permission && !user.permissions.includes(permission)) {
      throw new ForbiddenException(`The ${permission} permission is required`);
    }
    return true;
  }
}
