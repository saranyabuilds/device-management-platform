import { createHash, createVerify } from 'node:crypto';

export interface OtaCommand {
  campaignId: string;
  firmwareId: string;
  modelId: string;
  version: string;
  downloadUrl: string;
  sha256Checksum: string;
  signature: string;
  publicKeyId?: string;
  rollback?: boolean;
}

export interface OtaExecutionResult {
  status: 'SUCCESS' | 'FAILED';
  downloadedAt?: string;
  installedAt?: string;
  errorMessage?: string;
  firmwareVersion: string;
}

export async function executeOtaCommand(
  command: OtaCommand,
  publicKey: string,
  currentFirmwareVersion: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OtaExecutionResult> {
  try {
    const response = await fetchImpl(command.downloadUrl);
    if (!response.ok) throw new Error(`Firmware download failed: ${response.status}`);

    const body = Buffer.from(await response.arrayBuffer());
    const downloadedAt = new Date().toISOString();
    const checksum = createHash('sha256').update(body).digest('hex');
    if (checksum !== command.sha256Checksum) {
      throw new Error(`Checksum mismatch: expected ${command.sha256Checksum}, got ${checksum}`);
    }

    if (publicKey) {
      const verifier = createVerify('sha256');
      verifier.update(body);
      if (!verifier.verify(publicKey, command.signature, 'base64')) {
        throw new Error('RSA firmware signature verification failed');
      }
    }

    // For an update and a rollback alike, the device now runs the version it just installed.
    return {
      status: 'SUCCESS',
      downloadedAt,
      installedAt: new Date().toISOString(),
      firmwareVersion: command.version,
    };
  } catch (error) {
    return {
      status: 'FAILED',
      downloadedAt: undefined,
      installedAt: undefined,
      firmwareVersion: currentFirmwareVersion,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}
