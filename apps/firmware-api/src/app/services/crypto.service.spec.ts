import { Test, TestingModule } from '@nestjs/testing';
import { generateKeyPairSync } from 'crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CryptoService } from './crypto.service';

describe('CryptoService', () => {
  let service: CryptoService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [CryptoService],
    }).compile();

    service = module.get<CryptoService>(CryptoService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('computeSha256', () => {
    it('should compute SHA-256 hash', () => {
      const buffer = Buffer.from('test content');
      const hash = service.computeSha256(buffer);

      expect(hash).toBeDefined();
      expect(hash).toHaveLength(64); // SHA-256 produces 64 hex characters
      expect(hash).toMatch(/^[a-f0-9]{64}$/);
    });

    it('should produce consistent hashes', () => {
      const buffer = Buffer.from('test content');
      const hash1 = service.computeSha256(buffer);
      const hash2 = service.computeSha256(buffer);

      expect(hash1).toBe(hash2);
    });

    it('should produce different hashes for different content', () => {
      const buffer1 = Buffer.from('content 1');
      const buffer2 = Buffer.from('content 2');

      const hash1 = service.computeSha256(buffer1);
      const hash2 = service.computeSha256(buffer2);

      expect(hash1).not.toBe(hash2);
    });
  });

  describe('signFirmware', () => {
    it('should sign firmware with RSA-2048', () => {
      const buffer = Buffer.from('test firmware content');
      const result = service.signFirmware(buffer);

      expect(result).toBeDefined();
      expect(result.signature).toBeDefined();
      expect(result.algorithm).toBe('RSA-2048');
    });
  });

  describe('getPublicKeyId', () => {
    it('should return public key ID', () => {
      const keyId = service.getPublicKeyId();
      expect(keyId).toBeDefined();
      expect(typeof keyId).toBe('string');
    });
  });

  describe('signing keys kept in FIRMWARE_SIGNING_KEY_DIR', () => {
    const firmware = Buffer.from('firmware image');
    const savedEnv = { ...process.env };
    let keyDir: string;

    beforeEach(() => {
      keyDir = mkdtempSync(join(tmpdir(), 'signing-keys-'));
      process.env.FIRMWARE_SIGNING_KEY_DIR = keyDir;
      delete process.env.FIRMWARE_SIGNING_PRIVATE_KEY;
      delete process.env.FIRMWARE_SIGNING_PUBLIC_KEY;
      delete process.env.FIRMWARE_SIGNING_PUBLIC_KEY_ID;
    });

    afterEach(() => {
      process.env = { ...savedEnv };
      rmSync(keyDir, { recursive: true, force: true });
    });

    it('creates a key on first start and keeps signing with it after a restart', () => {
      const first = new CryptoService();
      const { signature } = first.signFirmware(firmware);

      const restarted = new CryptoService();

      expect(restarted.getPublicKeyId()).toBe(first.getPublicKeyId());
      expect(restarted.verifyFirmware(firmware, signature, first.getPublicKeyId())).toBe(true);
      const privateKeyFile = join(keyDir, `${first.getPublicKeyId()}.private.pem`);
      expect(statSync(privateKeyFile).mode & 0o777).toBe(0o600);
    });

    it('keeps rotated keys, so firmware signed before and after a rotation verifies after a restart', () => {
      const service = new CryptoService();
      const oldKeyId = service.getPublicKeyId();
      const signedBefore = service.signFirmware(firmware).signature;
      const { publicKeyId: newKeyId } = service.rotateSigningKey('tester');
      const signedAfter = service.signFirmware(firmware).signature;

      const restarted = new CryptoService();

      expect(restarted.getPublicKeyId()).toBe(newKeyId);
      expect(restarted.verifyFirmware(firmware, signedBefore, oldKeyId)).toBe(true);
      expect(restarted.verifyFirmware(firmware, signedAfter, newKeyId)).toBe(true);
      expect(
        restarted
          .getPublicKeys()
          .map((key) => key.publicKeyId)
          .sort(),
      ).toEqual([oldKeyId, newKeyId].sort());
    });

    it('saves a key given in FIRMWARE_SIGNING_PRIVATE_KEY as the first key', () => {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      process.env.FIRMWARE_SIGNING_PRIVATE_KEY = privateKey
        .export({ type: 'pkcs8', format: 'pem' })
        .toString();
      process.env.FIRMWARE_SIGNING_PUBLIC_KEY_ID = 'demo-key-2026-12';

      const service = new CryptoService();

      expect(service.getPublicKeyId()).toBe('demo-key-2026-12');
      expect(readFileSync(join(keyDir, 'current'), 'utf8').trim()).toBe('demo-key-2026-12');
      expect(readdirSync(keyDir).sort()).toEqual([
        'current',
        'demo-key-2026-12.private.pem',
        'demo-key-2026-12.public.pem',
      ]);
    });

    it('refuses to start when keys exist but none is marked current', () => {
      new CryptoService();
      rmSync(join(keyDir, 'current'));

      expect(() => new CryptoService()).toThrow(/no "current" file/);
    });
  });

  it('uses a throwaway key with its own id when no key is configured', () => {
    const savedEnv = { ...process.env };
    delete process.env.FIRMWARE_SIGNING_KEY_DIR;
    delete process.env.FIRMWARE_SIGNING_PRIVATE_KEY;
    try {
      expect(new CryptoService().getPublicKeyId()).toMatch(/^ephemeral-/);
    } finally {
      process.env = savedEnv;
    }
  });
});
