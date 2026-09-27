import crypto from 'node:crypto';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(value) {
  const normalized = String(value || '').toUpperCase().replace(/[\s=]/g, '');
  if (!/^[A-Z2-7]{16,128}$/.test(normalized)) return null;
  let bits = 0;
  let current = 0;
  const output = [];
  for (const character of normalized) {
    current = (current << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      output.push((current >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function codeFor(secret, counter) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', secret).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  const value = ((digest[offset] & 127) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(value % 1_000_000).padStart(6, '0');
}

// RFC 6238, 30-second period with one adjacent period allowed for clock drift.
export function verifyTotp(code, base32Secret) {
  const normalizedCode = String(code || '').replace(/\s/g, '');
  const secret = decodeBase32(base32Secret);
  if (!secret || !/^\d{6}$/.test(normalizedCode)) return false;
  const counter = Math.floor(Date.now() / 30_000);
  return [-1, 0, 1].some((drift) => crypto.timingSafeEqual(Buffer.from(codeFor(secret, counter + drift)), Buffer.from(normalizedCode)));
}

