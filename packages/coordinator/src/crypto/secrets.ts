import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EncryptedBlob {
  enc: string;
  iv: string;
  tag: string;
}

export class SecretVault {
  private readonly key: Buffer;

  constructor(hexKey?: string, fallbackKeyPath?: string) {
    const raw = (hexKey ?? process.env.AUTOBOOK_ENCRYPTION_KEY ?? '').trim();
    if (raw) {
      if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
        throw new Error('AUTOBOOK_ENCRYPTION_KEY must be a 64-character hex string (32 bytes).');
      }
      this.key = Buffer.from(raw, 'hex');
      return;
    }

    const keyFile = fallbackKeyPath ?? path.resolve(process.cwd(), 'data', '.master.key');
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    if (fs.existsSync(keyFile)) {
      const saved = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[0-9a-fA-F]{64}$/.test(saved)) {
        this.key = Buffer.from(saved, 'hex');
        return;
      }
    }

    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    this.key = generated;
  }

  encrypt(plaintext: string): EncryptedBlob {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      enc: enc.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
    };
  }

  decrypt(blob: EncryptedBlob): string {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.key,
      Buffer.from(blob.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(blob.enc, 'base64')),
      decipher.final(),
    ]);
    return dec.toString('utf8');
  }

  hashForDedup(scope: string, normalizedValue: string): string {
    return crypto
      .createHash('sha256')
      .update(`${scope}::${normalizedValue}`)
      .digest('hex');
  }
}
