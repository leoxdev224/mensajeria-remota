import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export async function loadAssets(publicDirectory, vendorDirectory) {
  const directory = path.join(publicDirectory, 'assets');
  const names = (await fs.readdir(directory)).filter(name => /\.(js|css|svg)$/.test(name)).sort();
  const sources = new Map(await Promise.all(names.map(async name => [name, await fs.readFile(path.join(directory, name), 'utf8')])));
  const { version: vendorVersion } = JSON.parse(await fs.readFile(path.join(vendorDirectory, 'package.json'), 'utf8'));
  const hash = crypto.createHash('sha256').update(vendorVersion);
  for (const [name, source] of sources) hash.update(name).update(source);
  const version = hash.digest('hex').slice(0, 20);
  const assets = new Map([...sources].map(([name, source]) => {
    const body = name.endsWith('.js') ? source
      .replace(/from (['"])\.\/([a-z0-9-]+\.js)\1/g, (_match, quote, file) => `from ${quote}/assets/${file}?v=${version}${quote}`)
      .replaceAll('/vendor/novnc/', `/vendor/novnc-${vendorVersion}/`) : source;
    return [name, { body, etag: `"${crypto.createHash('sha256').update(body).digest('hex')}"` }];
  }));
  const pages = Object.fromEntries(await Promise.all(['login', 'app', 'remote'].map(async name => {
    const html = await fs.readFile(path.join(publicDirectory, `${name}.html`), 'utf8');
    return [name, html.replace(/\/assets\/([a-z0-9.-]+)(["'])/g, (_match, file, quote) => `/assets/${file}?v=${version}${quote}`)];
  })));
  return { version, vendorVersion, assets, pages };
}
