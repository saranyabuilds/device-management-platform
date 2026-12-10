import { Injectable, Logger } from '@nestjs/common';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  createVerify,
  generateKeyPairSync,
  randomUUID,
} from 'crypto';
import { SigningKey, SigningKeyStore } from './signing-key-store';

@Injectable()
export class CryptoService {
  private readonly logger = new Logger(CryptoService.name);
  private privateKey!: string;
  private publicKey!: string;
  private publicKeyId!: string;
  /** Every public key this service has signed with, so older firmware still verifies after rotation. */
  private readonly publicKeys = new Map<string, string>();

  /** Set when keys are kept in FIRMWARE_SIGNING_KEY_DIR, so they survive restarts. */
  private readonly keyStore?: SigningKeyStore;

  /**
   * Where the signing key comes from, in order:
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

  /**
   * Compute SHA-256 checksum of a buffer
   */
  computeSha256(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  /**
   * Sign firmware buffer with RSA-2048
   */
  signFirmware(buffer: Buffer): { signature: string; algorithm: string } {
    try {
      const sign = createSign('sha256');
      sign.update(buffer);
      const signature = sign.sign(this.privateKey, 'base64');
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

  rotateSigningKey(actor = 'system'): { publicKeyId: string; publicKey: string } {
    const previousKeyId = this.publicKeyId;
    const key: SigningKey = { publicKeyId: this.newKeyId(), ...this.generateKeyPair() };
    // Save before switching, so a key that could not be stored is never used to sign.
    this.keyStore?.save(key);
    this.useKey(key);
    this.logger.warn(
      `Firmware signing key rotated by ${actor}: ${previousKeyId} -> ${this.publicKeyId}`,
    );
    return { publicKeyId: this.publicKeyId, publicKey: this.publicKey };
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
    this.privateKey = key.privateKey;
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
