import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';

export interface SigningKey {
  publicKeyId: string;
  privateKey: string;
  publicKey: string;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const PUBLIC_SUFFIX = '.public.pem';
const PRIVATE_SUFFIX = '.private.pem';
const CURRENT_FILE = 'current';

/**
 * Keeps firmware signing keys in a folder so they survive restarts:
 * `<keyId>.private.pem`, `<keyId>.public.pem` for every key ever used, and `current` naming the
 * key that signs new uploads. Public keys of earlier keys stay, so firmware signed before a
 * rotation still verifies.
 */
export class SigningKeyStore {
  constructor(private readonly dir: string) {}

  /**
   * Read the current key and every public key. When the folder holds no keys yet, `firstKey` is
   * saved as the current key.
   */
  load(firstKey: () => SigningKey): { current: SigningKey; publicKeys: Map<string, string> } {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });

    let currentId = this.readCurrentId();
    if (!currentId) {
      if (this.publicKeyIds().length > 0) {
        throw new Error(
          `Signing key folder ${this.dir} has keys but no "${CURRENT_FILE}" file naming the one to sign with`,
        );
      }
      const key = firstKey();
      this.save(key);
      currentId = key.publicKeyId;
    }

    const privateKeyPath = join(this.dir, `${currentId}${PRIVATE_SUFFIX}`);
    if (!existsSync(privateKeyPath)) {
      throw new Error(`Private key for the current signing key ${currentId} is missing`);
    }

    const publicKeys = new Map<string, string>();
    for (const id of this.publicKeyIds()) {
      publicKeys.set(id, readFileSync(join(this.dir, `${id}${PUBLIC_SUFFIX}`), 'utf8'));
    }
    const publicKey = publicKeys.get(currentId);
    if (!publicKey) {
      throw new Error(`Public key for the current signing key ${currentId} is missing`);
    }

    return {
      current: {
        publicKeyId: currentId,
        privateKey: readFileSync(privateKeyPath, 'utf8'),
        publicKey,
      },
      publicKeys,
    };
  }

  /** Every public key in the folder, by key ID (none if the folder does not exist). */
  publicKeys(): Map<string, string> {
    const keys = new Map<string, string>();
    if (!existsSync(this.dir)) return keys;
    for (const id of this.publicKeyIds()) {
      keys.set(id, readFileSync(join(this.dir, `${id}${PUBLIC_SUFFIX}`), 'utf8'));
    }
    return keys;
  }

  /** Write a key's files, then make it the current key. */
  save(key: SigningKey): void {
    assertKeyId(key.publicKeyId);
    this.writeAtomically(`${key.publicKeyId}${PRIVATE_SUFFIX}`, key.privateKey, 0o600);
    this.writeAtomically(`${key.publicKeyId}${PUBLIC_SUFFIX}`, key.publicKey, 0o644);
    this.writeAtomically(CURRENT_FILE, `${key.publicKeyId}\n`, 0o644);
  }

  private readCurrentId(): string | undefined {
    const path = join(this.dir, CURRENT_FILE);
    if (!existsSync(path)) return undefined;
    const id = readFileSync(path, 'utf8').trim();
    assertKeyId(id);
    return id;
  }

  private publicKeyIds(): string[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith(PUBLIC_SUFFIX))
      .map((name) => name.slice(0, -PUBLIC_SUFFIX.length))
      .filter((id) => KEY_ID_PATTERN.test(id));
  }

  private writeAtomically(name: string, content: string, mode: number): void {
    const path = join(this.dir, name);
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, content, { mode });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  }
}

function assertKeyId(id: string): void {
  if (!KEY_ID_PATTERN.test(id)) {
    throw new Error(`Invalid signing key id "${id}"`);
  }
}
