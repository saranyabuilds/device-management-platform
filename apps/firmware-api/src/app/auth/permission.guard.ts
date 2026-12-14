import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { requestContext } from './request-context';

const PERMISSION_KEY = 'requiredPermission';

/** Requires a signed-in user who holds this device-api permission (for example AUDIT_READ). */
export const RequirePermission = (permission: string) => SetMetadata(PERMISSION_KEY, permission);

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const permission = this.reflector.getAllAndOverride<string | undefined>(PERMISSION_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!permission) return true;

    const user = requestContext.current()?.user;
    if (!user) throw new UnauthorizedException('Sign in required');
    if (!user.permissions.includes(permission)) {
      throw new ForbiddenException(`The ${permission} permission is required`);
    }
    return true;
  }
}
