import crypto from 'node:crypto';
import { config } from './config.js';

const key = (() => {
  const decoded = Buffer.from(config.dataEncryptionKey, 'base64');
  if (decoded.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be exactly 32 bytes encoded as Base64.');
  return decoded;
})();

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function encodeBase32(buffer) {
  let bits = 0;
  let current = 0;
  let output = '';
  for (const byte of buffer) {
    current = (current << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(current >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(current << (5 - bits)) & 31];
  return output;
}

export function encryptSecret(value) {
  if (!value) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(value) {
  if (!value) return null;
  const [version, ivValue, tagValue, encryptedValue] = String(value).split('.');
  if (version !== 'v1' || !ivValue || !tagValue || !encryptedValue) throw new Error('Encrypted secret has an unsupported format.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivValue, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagValue, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encryptedValue, 'base64url')), decipher.final()]).toString('utf8');
}

export function generateTotpSecret() {
  return encodeBase32(crypto.randomBytes(20));
}

export function generateRecoveryCodes(count = 10) {
  return Array.from({ length: count }, () => {
    const value = encodeBase32(crypto.randomBytes(5));
    return `${value.slice(0, 4)}-${value.slice(4, 8)}`;
  });
}

export function hashRecoveryCode(value) {
  const normalized = String(value || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  return crypto.createHmac('sha256', key).update(`recovery:${normalized}`).digest('hex');
}
