import { createHmac, timingSafeEqual } from 'crypto';

/** The signed-in user, as device-api describes them in its access tokens. */
export interface AuthenticatedUser {
  readonly id: string;
  readonly email: string;
  readonly name: string | null;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
}

export class InvalidAccessTokenError extends Error {}

/** Same default as device-api, so local development works without configuration. */
const LOCAL_DEVELOPMENT_SECRET = 'local-development-jwt-secret-change-me-32-bytes-minimum';

export interface AccessTokenSettings {
  readonly secret: string;
  readonly issuer: string;
  /** Seconds of clock difference tolerated on expiry, as device-api does. */
  readonly clockSkewSeconds: number;
}

export function accessTokenSettingsFromEnv(env = process.env): AccessTokenSettings {
  // The development secret is in the repository, so anyone could sign tokens with it.
  if (!env['JWT_SECRET'] && env['NODE_ENV'] === 'production') {
    throw new Error('JWT_SECRET must be set in production (the same value as device-api)');
  }
  const secret = env['JWT_SECRET'] || LOCAL_DEVELOPMENT_SECRET;
  if (Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('JWT_SECRET must be at least 32 bytes');
  }
  return {
    secret,
    issuer: env['JWT_ISSUER'] || 'device-api',
    clockSkewSeconds: Number(env['JWT_CLOCK_SKEW_SECONDS'] ?? 30),
  };
}

/**
 * Checks an HS256 access token issued by device-api (signature, issuer, expiry) and returns the
 * user it names. Throws InvalidAccessTokenError for anything else.
 */
export function verifyAccessToken(
  token: string,
  settings: AccessTokenSettings,
  now: Date = new Date(),
): AuthenticatedUser {
  const parts = token.split('.');
  if (parts.length !== 3) throw new InvalidAccessTokenError('Malformed token');
  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  const header = parseSegment(encodedHeader);
  if (header['alg'] !== 'HS256') throw new InvalidAccessTokenError('Unsupported algorithm');

  const expected = createHmac('sha256', Buffer.from(settings.secret, 'utf8'))
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest();
  const actual = Buffer.from(encodedSignature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new InvalidAccessTokenError('Bad signature');
  }

  const claims = parseSegment(encodedPayload);
  if (claims['iss'] !== settings.issuer) throw new InvalidAccessTokenError('Wrong issuer');
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (typeof claims['exp'] !== 'number' || claims['exp'] + settings.clockSkewSeconds < nowSeconds) {
    throw new InvalidAccessTokenError('Token expired');
  }
  if (typeof claims['sub'] !== 'string' || !claims['sub']) {
    throw new InvalidAccessTokenError('Token has no subject');
  }

  return {
    id: claims['sub'],
    email: typeof claims['email'] === 'string' ? claims['email'] : claims['sub'],
    name: typeof claims['name'] === 'string' ? claims['name'] : null,
    roles: stringList(claims['roles']),
    permissions: stringList(claims['permissions']),
  };
}

function parseSegment(segment: string): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Reported below.
  }
  throw new InvalidAccessTokenError('Malformed token');
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}
