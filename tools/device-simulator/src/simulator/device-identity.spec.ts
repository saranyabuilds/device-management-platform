import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  certificateIsCurrent,
  deviceToken,
  loadOrCreateKey,
  publicKeyPem,
} from './device-identity';

describe('device identity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-identity-'));

  it('creates a P-256 key once, readable only by its owner, and reuses it', () => {
    const key = loadOrCreateKey(dir, 'SIM-001');
    expect(key).toContain('BEGIN PRIVATE KEY');
    expect(loadOrCreateKey(dir, 'SIM-001')).toBe(key);
    expect(statSync(join(dir, 'SIM-001.key')).mode & 0o777).toBe(0o600);
    expect(publicKeyPem(key)).toContain('BEGIN PUBLIC KEY');
  });

  it('signs an ES256 device token device-api can check with the public key', () => {
    const key = loadOrCreateKey(dir, 'SIM-002');
    const now = new Date('2026-12-14T10:00:00Z');
    const [header, claims, signature] = deviceToken('SIM-002', key, now, 300).split('.');

    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'ES256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      sub: 'SIM-002',
      aud: 'device-api',
      iat: now.getTime() / 1000,
      exp: now.getTime() / 1000 + 300,
    });
    const signed = verify(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey(publicKeyPem(key)), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    );
    expect(signed).toBe(true);
    // Raw r||s for P-256 is 64 bytes (a DER signature would be longer and vary).
    expect(Buffer.from(signature, 'base64url')).toHaveLength(64);
  });

  it('treats unreadable or unlisted certificates as needing renewal', () => {
    const key = loadOrCreateKey(dir, 'SIM-003');
    expect(certificateIsCurrent('not a certificate', key, 'not a ca', 'abc')).toBe(false);
  });
});
