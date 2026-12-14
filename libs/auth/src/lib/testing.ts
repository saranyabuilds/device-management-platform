import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { createHmac } from 'crypto';

/** Test helper: builds an access token the way device-api does (HS256, base64url segments). */
export function signToken(
  claims: Record<string, unknown>,
  secret: string,
  header: Record<string, unknown> = { alg: 'HS256' },
): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode(header)}.${encode(claims)}`;
  const signature = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

/**
 * Test helper: every route the controllers declare, as "GET /firmware/:id", without the global
 * prefix. Lets a service's access test fail when a route is added without an access rule.
 */
export function declaredRoutes(
  controllers: ReadonlyArray<new (...args: never[]) => unknown>,
): string[] {
  const join = (...parts: unknown[]) =>
    '/' +
    parts
      .flatMap((part) => (Array.isArray(part) ? part : [part]))
      .map((part) => String(part ?? '').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean)
      .join('/');

  return controllers.flatMap((controller) => {
    const base: unknown = Reflect.getMetadata(PATH_METADATA, controller);
    const prototype = controller.prototype as Record<string, unknown>;
    return Object.getOwnPropertyNames(prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => prototype[name])
      .filter(
        (handler) => typeof handler === 'function' && Reflect.hasMetadata(PATH_METADATA, handler),
      )
      .map((handler) => {
        const method =
          RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler as object) as number];
        return `${method} ${join(base, Reflect.getMetadata(PATH_METADATA, handler as object))}`;
      });
  });
}
