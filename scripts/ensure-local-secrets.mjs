import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const envPath = path.resolve(process.argv[2] || '.env');
let contents;
try {
  contents = await fs.readFile(envPath, 'utf8');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  contents = await fs.readFile(path.resolve('.env.example'), 'utf8');
}

const generators = {
  POSTGRES_PASSWORD: () => crypto.randomBytes(36).toString('base64url'),
  JWT_SECRET: () => crypto.randomBytes(48).toString('base64url'),
  DATA_ENCRYPTION_KEY: () => crypto.randomBytes(32).toString('base64'),
  DESKTOP_CONTROL_TOKEN: () => crypto.randomBytes(48).toString('base64url'),
  SEED_ADMIN_PASSWORD: () => crypto.randomBytes(24).toString('base64url'),
  SEED_OPERATOR_PASSWORD: () => crypto.randomBytes(24).toString('base64url')
};

const updated = [];
for (const [name, generate] of Object.entries(generators)) {
  const pattern = new RegExp(`^${name}=(.*)$`, 'm');
  const match = contents.match(pattern);
  if (!match || !match[1] || match[1].includes('replace-with-')) {
    const line = `${name}=${generate()}`;
    contents = match ? contents.replace(pattern, line) : `${contents.trimEnd()}\n${line}\n`;
    updated.push(name);
  }
}

await fs.writeFile(envPath, contents, { encoding: 'utf8', mode: 0o600 });
if (process.platform !== 'win32') await fs.chmod(envPath, 0o600);
console.log(updated.length ? `Generated: ${updated.join(', ')}` : 'All local secrets were already configured.');
