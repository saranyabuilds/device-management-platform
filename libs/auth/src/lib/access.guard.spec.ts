import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthenticatedUser } from './access-token';
import { AccessGuard, Public, RequirePermission } from './access.guard';
import { Permissions } from './permissions';
import { requestContext } from './request-context';

@RequirePermission(Permissions.CAMPAIGN_WRITE)
class Routes {
  change() {
    return undefined;
  }

  @RequirePermission(Permissions.CAMPAIGN_READ)
  read() {
    return undefined;
  }

  @Public()
  open() {
    return undefined;
  }
}

class Unmarked {
  anything() {
    return undefined;
  }
}

const user = (permissions: string[]): AuthenticatedUser => ({
  id: 'u-1',
  email: 'user@example.com',
  name: null,
  roles: [],
  permissions,
});

describe('AccessGuard', () => {
  const guard = new AccessGuard(new Reflector());

  const check = (
    target: { prototype: object; name: string },
    method: string,
    who: AuthenticatedUser | null,
  ) => {
    const context = {
      getHandler: () => (target.prototype as Record<string, unknown>)[method],
      getClass: () => target,
    } as unknown as ExecutionContext;
    return requestContext.run({ user: who, ipAddress: null }, () => guard.canActivate(context));
  };

  it('lets anyone call a @Public() route', () => {
    expect(check(Routes, 'open', null)).toBe(true);
  });

  it('refuses a request with no user, even on a route without a permission', () => {
    expect(() => check(Unmarked, 'anything', null)).toThrow(UnauthorizedException);
    expect(check(Unmarked, 'anything', user([]))).toBe(true);
  });

  it('uses the class permission when the method has none', () => {
    expect(() => check(Routes, 'change', user(['CAMPAIGN_READ']))).toThrow(ForbiddenException);
    expect(check(Routes, 'change', user(['CAMPAIGN_WRITE']))).toBe(true);
  });

  it('lets a method permission override the class one', () => {
    expect(check(Routes, 'read', user(['CAMPAIGN_READ']))).toBe(true);
    expect(() => check(Routes, 'read', user(['CAMPAIGN_WRITE']))).toThrow(ForbiddenException);
  });
});
