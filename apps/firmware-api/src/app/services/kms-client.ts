import { createHash } from 'crypto';

/** A key version as Cloud KMS lists it. */
export interface KmsKeyVersion {
  /** projects/…/cryptoKeys/<key>/cryptoKeyVersions/<n> */
  readonly name: string;
  readonly state: string;
  readonly algorithm: string;
  readonly createTime: string;
}

export interface KmsClientOptions {
  readonly endpoint?: string;
  readonly metadataEndpoint?: string;
  readonly fetch?: typeof fetch;
}

const TOKEN_MARGIN_MS = 60_000;
const ATTEMPTS = 3;

/**
 * Cloud KMS over its REST API, with access tokens from the GCE metadata server (the server's
 * service account). Every request and response that carries key material or a signature is
 * checked with CRC32C, as KMS recommends, and retried on 401 (new token), 429 and 5xx.
 */
export class KmsClient {
  private readonly endpoint: string;
  private readonly metadataEndpoint: string;
  private readonly fetch: typeof fetch;
  private token: { value: string; expiresAt: number } | null = null;

  constructor(options: KmsClientOptions = {}) {
    this.endpoint = (options.endpoint ?? 'https://cloudkms.googleapis.com').replace(/\/$/, '');
    this.metadataEndpoint = (options.metadataEndpoint ?? 'http://169.254.169.254').replace(
      /\/$/,
      '',
    );
    this.fetch = options.fetch ?? fetch;
  }

  /** Enabled versions of the key, oldest first. */
  async enabledVersions(key: string): Promise<KmsKeyVersion[]> {
    const versions: KmsKeyVersion[] = [];
    let pageToken = '';
    do {
      const query = new URLSearchParams({ filter: 'state=ENABLED', pageSize: '100' });
      if (pageToken) query.set('pageToken', pageToken);
      const page = await this.call<{ cryptoKeyVersions?: KmsKeyVersion[]; nextPageToken?: string }>(
        'GET',
        `${key}/cryptoKeyVersions?${query}`,
      );
      versions.push(...(page.cryptoKeyVersions ?? []));
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);
    return versions.sort((a, b) => versionNumber(a.name) - versionNumber(b.name));
  }

  async version(name: string): Promise<KmsKeyVersion> {
    return this.call<KmsKeyVersion>('GET', name);
  }

  /** Starts a new version; KMS generates its key (a few seconds for an HSM RSA key). */
  async createVersion(key: string): Promise<KmsKeyVersion> {
    return this.call<KmsKeyVersion>('POST', `${key}/cryptoKeyVersions`, {});
  }

  async publicKeyPem(version: string): Promise<string> {
    const response = await this.call<{ pem: string; pemCrc32c?: string }>(
      'GET',
      `${version}/publicKey`,
    );
    if (
      response.pemCrc32c !== undefined &&
      Number(response.pemCrc32c) !== crc32c(Buffer.from(response.pem))
    ) {
      throw new Error(`Public key of ${version} was corrupted in transit`);
    }
    return response.pem;
  }

  /** Signs the SHA-256 digest of data; returns the signature. */
  async signSha256(version: string, data: Buffer): Promise<Buffer> {
    const digest = createHash('sha256').update(data).digest();
    const response = await this.call<{
      signature: string;
      signatureCrc32c: string;
      verifiedDigestCrc32c: boolean;
    }>('POST', `${version}:asymmetricSign`, {
      digest: { sha256: digest.toString('base64') },
      digestCrc32c: String(crc32c(digest)),
    });
    const signature = Buffer.from(response.signature, 'base64');
    if (!response.verifiedDigestCrc32c || Number(response.signatureCrc32c) !== crc32c(signature)) {
      throw new Error(`Signing with ${version} was corrupted in transit`);
    }
    return signature;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let lastError: Error = new Error('not called');
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const response = await this.fetch(`${this.endpoint}/v1/${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${await this.accessToken()}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return (await response.json()) as T;
      lastError = new Error(
        `Cloud KMS ${method} ${path} failed: HTTP ${response.status} ${await response.text()}`,
      );
      if (response.status === 401) this.token = null;
      else if (response.status !== 429 && response.status < 500) break;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
    throw lastError;
  }

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - TOKEN_MARGIN_MS) return this.token.value;
    const response = await this.fetch(
      `${this.metadataEndpoint}/computeMetadata/v1/instance/service-accounts/default/token`,
      { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5_000) },
    );
    if (!response.ok) {
      throw new Error(`No access token from the metadata server: HTTP ${response.status}`);
    }
    const token = (await response.json()) as { access_token: string; expires_in: number };
    this.token = { value: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
    return token.access_token;
  }
}

export function versionNumber(name: string): number {
  return Number(name.slice(name.lastIndexOf('/') + 1));
}

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC32C (Castagnoli), as Cloud KMS uses for integrity checks. */
export function crc32c(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC32C_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
