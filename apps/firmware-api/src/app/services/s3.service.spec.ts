import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { S3Service } from './s3.service';

describe('S3Service', () => {
  const savedEnv = { ...process.env };
  let sent: PutObjectCommand[];

  beforeEach(() => {
    sent = [];
    jest.spyOn(S3Client.prototype, 'send').mockImplementation(async (command) => {
      sent.push(command as PutObjectCommand);
      return {} as never;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  const upload = async () => {
    await new S3Service().uploadFirmware(
      'model/1.0.0/fw.bin',
      Buffer.from('x'),
      'application/octet-stream',
    );
    return sent[0].input;
  };

  it('asks for server-side encryption by default (MinIO, AWS)', async () => {
    delete process.env.S3_SERVER_SIDE_ENCRYPTION;
    expect((await upload()).ServerSideEncryption).toBe('AES256');
  });

  it('leaves the header out for stores that encrypt by themselves (Cloud Storage)', async () => {
    process.env.S3_SERVER_SIDE_ENCRYPTION = 'none';
    expect((await upload()).ServerSideEncryption).toBeUndefined();
  });

  it('sends checksums only when S3 requires them', async () => {
    const config = (new S3Service() as unknown as { s3Client: S3Client }).s3Client.config;
    expect(await config.requestChecksumCalculation()).toBe('WHEN_REQUIRED');
    expect(await config.responseChecksumValidation()).toBe('WHEN_REQUIRED');
  });
});
