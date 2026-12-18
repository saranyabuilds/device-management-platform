import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
  generateKeyPairSync,
  randomUUID,
} from 'crypto';
import { KmsClient, versionNumber } from './kms-client';
import { SigningKey, SigningKeyStore } from './signing-key-store';

/** How often each copy looks for a newer key version in Cloud KMS (a rotation by another copy). */
const KMS_REFRESH_MS = 5 * 60_000;

@Injectable()
export class CryptoService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CryptoService.name);
  /** Signs data with the current key (locally, or in Cloud KMS). */
  private signer!: (data: Buffer) => Promise<Buffer>;
  private publicKey!: string;
  private publicKeyId!: string;
  /** Every public key this service has signed with, so older firmware still verifies after rotation. */
  private readonly publicKeys = new Map<string, string>();

  /** Set when keys are kept in FIRMWARE_SIGNING_KEY_DIR, so they survive restarts. */
  private readonly keyStore?: SigningKeyStore;
  /** The Cloud KMS key (projects/…/cryptoKeys/…) when FIRMWARE_SIGNING_KMS_KEY is set. */
  private readonly kmsKey = process.env.FIRMWARE_SIGNING_KMS_KEY?.trim() || undefined;
  private readonly kms?: KmsClient;
  private kmsRefresh: NodeJS.Timeout | null = null;

  /**
   * Where the signing key comes from, in order:
   * 0. FIRMWARE_SIGNING_KMS_KEY: a Cloud KMS key (RSA_SIGN_PKCS1_2048_SHA256). Its newest
   *    enabled version signs; every enabled version, and every public key left in
   *    FIRMWARE_SIGNING_KEY_DIR from before, verifies. The private key never leaves KMS.
   * 1. FIRMWARE_SIGNING_KEY_DIR: keys kept in that folder, including rotated ones. The first
   *    start saves FIRMWARE_SIGNING_PRIVATE_KEY there if set, otherwise a new key.
   * 2. FIRMWARE_SIGNING_PRIVATE_KEY (and optional FIRMWARE_SIGNING_PUBLIC_KEY/_ID). Rotated keys
   *    are lost on restart.
   * 3. Neither: a throwaway key for local development. Firmware signed with it cannot be
   *    verified after a restart.
   */
  constructor() {
    const keyDir = process.env.FIRMWARE_SIGNING_KEY_DIR;
    const configuredKey = this.configuredKey();

    if (this.kmsKey) {
      this.kms = new KmsClient({
        endpoint: process.env.CLOUD_KMS_ENDPOINT,
        metadataEndpoint: process.env.GCE_METADATA_ENDPOINT,
      });
      // Keys used before the move to KMS: they only verify the firmware they signed.
      if (keyDir) {
        for (const [id, publicKey] of new SigningKeyStore(keyDir).publicKeys()) {
          this.publicKeys.set(id, publicKey);
        }
      }
      return; // The KMS key is loaded in onModuleInit.
    }

    if (keyDir) {
      this.keyStore = new SigningKeyStore(keyDir);
      const { current, publicKeys } = this.keyStore.load(
        () => configuredKey ?? { publicKeyId: this.newKeyId(), ...this.generateKeyPair() },
      );
      this.useKey(current);
      for (const [id, publicKey] of publicKeys) this.publicKeys.set(id, publicKey);
      this.logger.log(
        `Signing with ${current.publicKeyId}; ${publicKeys.size} key(s) in ${keyDir}`,
      );
      return;
    }

    if (configuredKey) {
      this.useKey(configuredKey);
      return;
    }

    this.useKey({
      publicKeyId: `ephemeral-${randomUUID().slice(0, 8)}`,
      ...this.generateKeyPair(),
    });
    if (process.env.NODE_ENV !== 'test') {
      this.logger.warn(
        'No signing key configured (FIRMWARE_SIGNING_KEY_DIR or FIRMWARE_SIGNING_PRIVATE_KEY): ' +
          'using a throwaway key. Firmware uploaded now cannot be verified after a restart.',
      );
    }
  }

  async onModuleInit(): Promise<void> {
    if (!this.kms || !this.kmsKey) return;
    await this.loadKmsVersions();
    // A signature from KMS is checked locally before the service is used.
    const probe = Buffer.from(`firmware-api start ${Date.now()}`);
    const { signature } = await this.signFirmware(probe);
    if (!this.verifyFirmware(probe, signature)) {
      throw new Error(`Cloud KMS key ${this.publicKeyId} does not sign correctly`);
    }
    this.logger.log(
      `Signing with Cloud KMS key ${this.kmsKey} (${this.publicKeyId}); ${this.publicKeys.size} key(s) verify`,
    );
    this.kmsRefresh = setInterval(() => {
      this.loadKmsVersions().catch((error) =>
        this.logger.warn(`Could not refresh the KMS key versions: ${(error as Error).message}`),
      );
    }, KMS_REFRESH_MS);
    this.kmsRefresh.unref();
  }

  onModuleDestroy(): void {
    if (this.kmsRefresh) clearInterval(this.kmsRefresh);
  }

  /** Reads the key's enabled versions; the newest signs from now on. */
  private async loadKmsVersions(): Promise<void> {
    const kms = this.kms as KmsClient;
    const key = this.kmsKey as string;
    const versions = await kms.enabledVersions(key);
    if (versions.length === 0) {
      throw new Error(`Cloud KMS key ${key} has no enabled version to sign with`);
    }
    for (const version of versions) {
      if (version.algorithm !== 'RSA_SIGN_PKCS1_2048_SHA256') {
        throw new Error(`${version.name} is ${version.algorithm}, not RSA_SIGN_PKCS1_2048_SHA256`);
      }
      const id = this.kmsKeyId(version.name);
      if (!this.publicKeys.has(id)) this.publicKeys.set(id, await kms.publicKeyPem(version.name));
    }
    const newest = versions[versions.length - 1].name;
    const newestId = this.kmsKeyId(newest);
    if (newestId !== this.publicKeyId) {
      if (this.publicKeyId) this.logger.log(`Now signing with ${newestId}`);
      this.useKmsVersion(newest);
    }
  }

  private useKmsVersion(version: string): void {
    const id = this.kmsKeyId(version);
    this.publicKeyId = id;
    this.publicKey = this.publicKeys.get(id) as string;
    this.signer = (data) => (this.kms as KmsClient).signSha256(version, data);
  }

  /** Key IDs of KMS versions: "<key name>-v<number>", for example firmware-signing-v2. */
  private kmsKeyId(version: string): string {
    const key = this.kmsKey as string;
    return `${key.slice(key.lastIndexOf('/') + 1)}-v${versionNumber(version)}`;
  }

  /**
   * Compute SHA-256 checksum of a buffer
   */
  computeSha256(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Sign firmware buffer with RSA-2048
   */
  async signFirmware(buffer: Buffer): Promise<{ signature: string; algorithm: string }> {
    try {
      const signature = (await this.signer(buffer)).toString('base64');
      return {
        signature,
        algorithm: 'RSA-2048',
      };
    } catch (error) {
      this.logger.error(`Failed to sign firmware: ${error}`);
      throw error;
    }
  }

  /**
   * Verify firmware signature. Pass the key ID the firmware was signed with; without one, the
   * current key is used.
   */
  verifyFirmware(buffer: Buffer, signatureBase64: string, publicKeyId?: string): boolean {
    const publicKey = publicKeyId ? this.publicKeys.get(publicKeyId) : this.publicKey;
    if (!publicKey) {
      this.logger.warn(`Unknown signing key ${publicKeyId}; cannot verify firmware signature`);
      return false;
    }
    try {
      const verify = createVerify('sha256');
      verify.update(buffer);
      return verify.verify(publicKey, signatureBase64, 'base64');
    } catch (error) {
      this.logger.error(`Failed to verify firmware signature: ${error}`);
      return false;
    }
  }

  getPublicKeyId(): string {
    return this.publicKeyId;
  }

  async rotateSigningKey(actor = 'system'): Promise<{ publicKeyId: string; publicKey: string }> {
    const previousKeyId = this.publicKeyId;
    if (this.kms && this.kmsKey) {
      await this.rotateInKms();
      this.logger.warn(
        `Firmware signing key rotated by ${actor}: ${previousKeyId} -> ${this.publicKeyId}`,
      );
      return { publicKeyId: this.publicKeyId, publicKey: this.publicKey };
    }
    const key: SigningKey = { publicKeyId: this.newKeyId(), ...this.generateKeyPair() };
    // Save before switching, so a key that could not be stored is never used to sign.
    this.keyStore?.save(key);
    this.useKey(key);
    this.logger.warn(
      `Firmware signing key rotated by ${actor}: ${previousKeyId} -> ${this.publicKeyId}`,
    );
    return { publicKeyId: this.publicKeyId, publicKey: this.publicKey };
  }

  /** Adds a key version in KMS, waits until KMS has generated it, then signs with it. */
  private async rotateInKms(): Promise<void> {
    const kms = this.kms as KmsClient;
    let version = await kms.createVersion(this.kmsKey as string);
    for (let waited = 0; version.state !== 'ENABLED'; waited += 1_000) {
      if (waited >= 60_000 || !['PENDING_GENERATION', 'ENABLED'].includes(version.state)) {
        throw new Error(`New key version ${version.name} is ${version.state}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      version = await kms.version(version.name);
    }
    this.publicKeys.set(this.kmsKeyId(version.name), await kms.publicKeyPem(version.name));
    this.useKmsVersion(version.name);
  }

  getSigningKeyInfo(): { publicKeyId: string; algorithm: 'RSA-2048' } {
    return { publicKeyId: this.publicKeyId, algorithm: 'RSA-2048' };
  }

  /** Public keys only (safe to publish): what devices use to check firmware signatures. */
  getPublicKeys(): { publicKeyId: string; publicKey: string; current: boolean }[] {
    return Array.from(this.publicKeys.entries()).map(([publicKeyId, publicKey]) => ({
      publicKeyId,
      publicKey,
      current: publicKeyId === this.publicKeyId,
    }));
  }

  private useKey(key: SigningKey): void {
    const privateKey = key.privateKey;
    this.signer = async (data) => createSign('sha256').update(data).sign(privateKey);
    this.publicKey = key.publicKey;
    this.publicKeyId = key.publicKeyId;
    this.publicKeys.set(key.publicKeyId, key.publicKey);
  }

  /** The key given in FIRMWARE_SIGNING_PRIVATE_KEY, if any. */
  private configuredKey(): SigningKey | undefined {
    const privateKey = process.env.FIRMWARE_SIGNING_PRIVATE_KEY;
    if (!privateKey) return undefined;
    return {
      publicKeyId: process.env.FIRMWARE_SIGNING_PUBLIC_KEY_ID || 'prod-key-2026-06',
      privateKey,
      publicKey:
        process.env.FIRMWARE_SIGNING_PUBLIC_KEY ||
        createPublicKey(createPrivateKey(privateKey))
          .export({ type: 'spki', format: 'pem' })
          .toString(),
    };
  }

  private newKeyId(): string {
    return `firmware-key-${randomUUID().slice(0, 8)}-${Date.now()}`;
  }

  /**
   * Generate a new RSA key pair
   */
  generateKeyPair(): { privateKey: string; publicKey: string } {
    try {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      return {
        privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
        publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      };
    } catch (error) {
      this.logger.error(`Failed to generate key pair: ${error}`);
      throw error;
    }
  }

  /**
   * Generate a random key identifier
   */
  generateKeyIdentifier(): string {
    return randomUUID();
  }
}
