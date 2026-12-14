import {
  accessTokenSettingsFromEnv,
  InvalidAccessTokenError,
  verifyAccessToken,
} from './access-token';
import { signToken as sign } from './testing';

const signToken = (
  claims: Record<string, unknown>,
  secret = settings.secret,
  header?: Record<string, unknown>,
) => sign(claims, secret, header);

const settings = {
  secret: 'test-secret-that-is-at-least-32-bytes-long',
  issuer: 'device-api',
  clockSkewSeconds: 30,
};
const now = new Date('2026-12-14T10:00:00Z');
const nowSeconds = Math.floor(now.getTime() / 1000);

const validClaims = {
  iss: 'device-api',
  sub: 'user-1',
  email: 'admin@example.com',
  name: 'Platform Admin',
  roles: ['SUPER_ADMIN'],
  permissions: ['AUDIT_READ', 'DEVICE_READ'],
  iat: nowSeconds - 60,
  exp: nowSeconds + 600,
};

describe('verifyAccessToken', () => {
  it('returns the user named by a valid device-api token', () => {
    expect(verifyAccessToken(signToken(validClaims), settings, now)).toEqual({
      id: 'user-1',
      email: 'admin@example.com',
      name: 'Platform Admin',
      roles: ['SUPER_ADMIN'],
      permissions: ['AUDIT_READ', 'DEVICE_READ'],
    });
  });

  it.each([
    ['signed with another secret', signToken(validClaims, 'another-secret-also-32-bytes-long!!')],
    ['from another issuer', signToken({ ...validClaims, iss: 'someone-else' })],
    ['expired', signToken({ ...validClaims, exp: nowSeconds - 120 })],
    ['without an expiry', signToken({ ...validClaims, exp: undefined })],
    ['using alg "none"', signToken(validClaims, settings.secret, { alg: 'none' })],
    ['malformed', 'not-a-token'],
  ])('rejects a token %s', (_description, token) => {
    expect(() => verifyAccessToken(token, settings, now)).toThrow(InvalidAccessTokenError);
  });

  it('accepts a token that expired within the allowed clock skew', () => {
    const token = signToken({ ...validClaims, exp: nowSeconds - 10 });
    expect(verifyAccessToken(token, settings, now).email).toBe('admin@example.com');
  });

  it('rejects a token whose payload was changed after signing', () => {
    const [header, , signature] = signToken(validClaims).split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...validClaims, permissions: ['ROLE_MANAGE'] }),
    ).toString('base64url');
    expect(() => verifyAccessToken(`${header}.${forged}.${signature}`, settings, now)).toThrow(
      InvalidAccessTokenError,
    );
  });
});

describe('accessTokenSettingsFromEnv', () => {
  it('uses the same local default secret as device-api', () => {
    expect(accessTokenSettingsFromEnv({}).secret).toBe(
      'local-development-jwt-secret-change-me-32-bytes-minimum',
    );
  });

  it('refuses a secret shorter than 32 bytes', () => {
    expect(() => accessTokenSettingsFromEnv({ JWT_SECRET: 'short' })).toThrow('at least 32 bytes');
  });

  it('refuses to start in production without a secret, rather than use the public default', () => {
    expect(() => accessTokenSettingsFromEnv({ NODE_ENV: 'production' })).toThrow(
      'JWT_SECRET must be set in production',
    );
    const secret = 'a-production-secret-of-at-least-32-bytes';
    expect(accessTokenSettingsFromEnv({ NODE_ENV: 'production', JWT_SECRET: secret }).secret).toBe(
      secret,
    );
  });
});
