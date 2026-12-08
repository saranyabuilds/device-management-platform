import { Injectable, Logger } from '@nestjs/common';
import { createHash, createSign, createVerify, generateKeyPairSync, randomUUID } from 'crypto';

@Injectable()
export class CryptoService {
  private readonly logger = new Logger(CryptoService.name);
  private privateKey: string;
  private publicKey: string;
  private publicKeyId: string;
  /** Every public key this service has signed with, so older firmware still verifies after rotation. */
  private readonly publicKeys = new Map<string, string>();

  constructor() {
    this.privateKey = process.env.FIRMWARE_SIGNING_PRIVATE_KEY || this.generateTestPrivateKey();
    this.publicKey = process.env.FIRMWARE_SIGNING_PUBLIC_KEY || this.generateTestPublicKey();
    this.publicKeyId = process.env.FIRMWARE_SIGNING_PUBLIC_KEY_ID || 'prod-key-2026-06';
    this.publicKeys.set(this.publicKeyId, this.publicKey);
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
    const keyPair = this.generateKeyPair();
    this.privateKey = keyPair.privateKey;
    this.publicKey = keyPair.publicKey;
    this.publicKeyId = `firmware-key-${randomUUID().slice(0, 8)}-${Date.now()}`;
    this.publicKeys.set(this.publicKeyId, this.publicKey);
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

  private generateTestPrivateKey(): string {
    if (!process.env.FIRMWARE_SIGNING_PRIVATE_KEY) {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    }
    return process.env.FIRMWARE_SIGNING_PRIVATE_KEY;
  }

  private generateTestPublicKey(): string {
    if (!process.env.FIRMWARE_SIGNING_PUBLIC_KEY) {
      return this.derivePublicKeyFromPrivate();
    }
    return process.env.FIRMWARE_SIGNING_PUBLIC_KEY;
  }

  private derivePublicKeyFromPrivate(): string {
    try {
      const { createPrivateKey, createPublicKey } = require('crypto') as typeof import('crypto');
      return createPublicKey(createPrivateKey(this.privateKey))
        .export({ type: 'spki', format: 'pem' })
        .toString();
    } catch {
      return '';
    }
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
