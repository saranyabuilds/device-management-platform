import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A virtual device's identity: an EC P-256 key pair that never leaves the device (here: a file
 * readable only by the simulator) and the client certificate device-api's CA issued for it.
 */
export interface DeviceIdentity {
  serialNumber: string;
  keyPem: string;
  certPem: string;
}

/** Loads the device's private key from the credentials folder, creating it on first use. */
export function loadOrCreateKey(dir: string, serialNumber: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${serialNumber}.key`);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(file, privateKey, { mode: 0o600 });
  chmodSync(file, 0o600);
  return privateKey;
}

export function publicKeyPem(keyPem: string): string {
  return createPublicKey(createPrivateKey(keyPem)).export({
    type: 'spki',
    format: 'pem',
  }) as string;
}

export function readCertificate(dir: string, serialNumber: string): string | null {
  const file = join(dir, `${serialNumber}.crt`);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

export function saveCertificate(dir: string, serialNumber: string, certPem: string): void {
  writeFileSync(join(dir, `${serialNumber}.crt`), certPem, { mode: 0o644 });
}

/**
 * Whether a stored certificate can still be used: issued by this CA for this key, not expiring
 * within a day, and the one device-api currently lists for the device (so a revoked or replaced
 * certificate, or one from an earlier CA, is renewed instead of failing at the broker).
 */
export function certificateIsCurrent(
  certPem: string,
  keyPem: string,
  caPem: string,
  registryCertificateId: string | null | undefined,
  now: Date = new Date(),
): boolean {
  try {
    const certificate = new X509Certificate(certPem);
    const ca = new X509Certificate(caPem);
    if (!certificate.checkIssued(ca) || !certificate.verify(ca.publicKey)) return false;
    if (!certificate.checkPrivateKey(createPrivateKey(keyPem))) return false;
    if (new Date(certificate.validTo).getTime() - now.getTime() < 24 * 3600 * 1000) return false;
    return (
      !!registryCertificateId &&
      BigInt(`0x${certificate.serialNumber}`) === BigInt(`0x${registryCertificateId}`)
    );
  } catch {
    return false;
  }
}

/**
 * A short-lived token the device signs with its own key (ES256), which device-api accepts as
 * "Authorization: Device <token>" for this device only.
 */
export function deviceToken(
  serialNumber: string,
  keyPem: string,
  now: Date = new Date(),
  lifetimeSeconds = 300,
): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const issuedAt = Math.floor(now.getTime() / 1000);
  const body = `${encode({ alg: 'ES256', typ: 'JWT' })}.${encode({
    sub: serialNumber,
    aud: 'device-api',
    iat: issuedAt,
    exp: issuedAt + lifetimeSeconds,
  })}`;
  // JWS wants the raw r||s signature, not DER.
  const signature = sign('sha256', Buffer.from(body), {
    key: createPrivateKey(keyPem),
    dsaEncoding: 'ieee-p1363',
  });
  return `${body}.${signature.toString('base64url')}`;
}
