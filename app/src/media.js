import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import crypto from 'node:crypto';
import multer from 'multer';
import { pool } from './db.js';
import { config } from './config.js';
import { SnapshotCache } from './cache.js';

export const mediaDirectoryFor = () => '/data/media';
const staging = '/tmp/portal-uploads';
const usageCache = new SnapshotCache(3000);
export const cachedLibraryUsage = directory => usageCache.get(directory, () => libraryUsage(directory));
export const invalidateLibraryUsage = () => usageCache.invalidate(mediaDirectoryFor());
const thumbnails = new Map();
const thumbnailPending = new Map();
let thumbnailBytes = 0;
let thumbnailRunning = 0;
const thumbnailWaiters = [];
function rememberThumbnail(name, buffer) {
  const old = thumbnails.get(name);
  if (old) thumbnailBytes -= old.length;
  thumbnails.delete(name);
  thumbnails.set(name, buffer); thumbnailBytes += buffer.length;
  while (thumbnails.size > 128 || thumbnailBytes > 8 * 1024 * 1024) {
    const first = thumbnails.keys().next().value;
    thumbnailBytes -= thumbnails.get(first).length; thumbnails.delete(first);
  }
  return buffer;
}
function forgetThumbnail(name) {
  const old = thumbnails.get(name);
  if (old) { thumbnailBytes -= old.length; thumbnails.delete(name); }
}
async function thumbnailSlot() {
  if (thumbnailRunning >= 2) {
    if (thumbnailWaiters.length >= 32) { const error = new Error('Demasiadas miniaturas pendientes.'); error.status = 429; throw error; }
    await new Promise(resolve => thumbnailWaiters.push(resolve));
  } else thumbnailRunning++;
  return () => { const next = thumbnailWaiters.shift(); if (next) next(); else thumbnailRunning--; };
}
export async function imageThumbnail(directory, name) {
  if (thumbnails.has(name)) return rememberThumbnail(name, thumbnails.get(name));
  if (thumbnailPending.has(name)) return thumbnailPending.get(name);
  const pending = (async () => {
    const release = await thumbnailSlot();
    try {
      const buffer = await sharp(path.join(directory, name), { limitInputPixels: config.maxImagePixels })
        .timeout({ seconds: 4 }).rotate().resize(104, 104, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 70 }).toBuffer();
      return rememberThumbnail(name, buffer);
    } finally { release(); }
  })();
  thumbnailPending.set(name, pending);
  try { return await pending; } finally { thumbnailPending.delete(name); }
}
sharp.concurrency(1);
sharp.cache({ memory: 32, files: 0, items: 32 });
let uploads = 0;
export function limitUploads(_request, response, next) {
  if (uploads >= 2) return response.status(429).json({ error: 'Hay otras imágenes procesándose. Intentá nuevamente en unos segundos.' });
  uploads++;
  let released = false;
  let processing = false;
  const release = () => { if (!released) { released = true; uploads--; } };
  response.once('finish', release);
  response.once('close', () => { if (!processing) release(); });
  // After multipart reception, a disconnected client must not free the slot
  // while its image decoder is still using memory.
  response.locals.beginUploadProcessing = () => { processing = true; };
  response.locals.releaseUpload = release;
  next();
}
export async function cleanupStaging() {
  const files = await fs.readdir(staging, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const file of files) {
    if (!file.isFile() || !/^[a-f0-9-]+\.(upload|webp)$/.test(file.name)) continue;
    const filename = path.join(staging, file.name);
    const stat = await fs.stat(filename).catch(() => null);
    if (stat && stat.mtimeMs < Date.now() - 120000) await fs.unlink(filename).catch(() => {});
  }
}
export const upload = multer({
  storage: multer.diskStorage({
    destination: async (_req, _file, done) => { try { await fs.mkdir(staging, { recursive: true, mode: 0o700 }); done(null, staging); } catch (error) { done(error); } },
    filename: (_req, _file, done) => done(null, `${crypto.randomUUID()}.upload`)
  }),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 1, parts: 2, fieldSize: 1024, fieldNameSize: 32, headerPairs: 32 },
  fileFilter: (_req, file, done) => done(null, ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.mimetype))
});

// Count the physical library, including imported campaigns and PDFs. Symlinks
// are never followed. Mutations call this fresh under the database lock;
// only the displayed usage may use the short-lived snapshot above.
export async function libraryUsage(directory) {
  let bytes = 0; let count = 0;
  async function visit(root) {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      const file = path.join(root, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        const stat = await fs.stat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (stat) { bytes += stat.size; count++; }
      }
    }
  }
  await fs.mkdir(directory, { recursive: true });
  await visit(directory);
  return { bytes, count };
}

export async function saveImage(request, workspace, tags) {
  const file = request.file;
  const directory = mediaDirectoryFor(workspace);
  const temporary = path.join(staging, `${crypto.randomUUID()}.webp`);
  let destination;
  let committed = false;
  let client;
  try {
    const input = sharp(file.path, { animated: true, limitInputPixels: config.maxImagePixels, failOn: 'warning' });
    const info = await input.metadata();
    const formats = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/gif': 'gif', 'image/webp': 'webp' };
    if (formats[file.mimetype] !== info.format || !info.width || !info.height || info.width > 8192 || (info.pageHeight || info.height) > 8192 || info.width * info.height > config.maxImagePixels) {
      const error = new Error('La imagen no es válida o supera las dimensiones permitidas.'); error.status = 400; throw error;
    }
    await input.timeout({ seconds: 8 }).webp({ quality: 90 }).toFile(temporary);
    const bytes = (await fs.stat(temporary)).size;
    if (bytes > config.maxUploadMb * 1024 * 1024) { const error = new Error('La imagen procesada supera el máximo permitido.'); error.status = 400; throw error; }
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`media:${workspace}`]);
    const usage = await libraryUsage(directory);
    if (usage.count >= config.maxMediaFiles || usage.bytes + bytes > config.mediaQuotaMb * 1024 * 1024) {
      const error = new Error('La biblioteca alcanzó su límite de almacenamiento.'); error.status = 409; throw error;
    }
    const id = crypto.randomUUID();
    const storedName = `${crypto.randomUUID()}.webp`;
    const originalName = path.basename(file.originalname).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255) || 'imagen';
    destination = path.join(directory, storedName);
    // rename cannot cross Docker mounts; exclusive copy plus rollback cleanup.
    await fs.copyFile(temporary, destination, fs.constants.COPYFILE_EXCL);
    await client.query('INSERT INTO media_files (id, original_name, stored_name, mime_type, bytes, tags, uploaded_by, workspace) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [id, originalName, storedName, 'image/webp', bytes, tags, request.user.id, workspace]);
    await client.query('COMMIT');
    committed = true;
    client.release(); client = null;
    invalidateLibraryUsage();
    // Warm the bounded cache outside the transaction; originals remain intact.
    await imageThumbnail(directory, storedName).catch(() => {});
    return { id, originalName, storedName, tags, remotePath: `/shared/images/${storedName}` };
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => {});
    if (destination && !committed) await fs.unlink(destination).catch(() => {});
    if (!error.status && /Input|image|pixel|corrupt|decode|buffer|header/i.test(error.message)) error.status = 400;
    throw error;
  } finally {
    client?.release();
    await fs.unlink(file.path).catch(() => {});
    await fs.unlink(temporary).catch(() => {});
  }
}

// A crash between filesystem rename/copy and COMMIT must not lose images or
// leave unaccounted uploads. Unknown UUID-named files are quarantined, not
// deleted: their name alone cannot prove they were created by this application.
// Imported directories and PDFs are never moved.
export async function recoverMedia() {
  const client = await pool.connect();
  const directory = mediaDirectoryFor('main');
  const managedName = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(webp|png|jpg|gif)$/;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['media:main']);
    await fs.mkdir(directory, { recursive: true });
    const { rows } = await client.query('SELECT stored_name FROM media_files');
    const known = new Set(rows.map(row => row.stored_name));
    const pending = path.join(directory, '.pending-delete');
    const trash = await fs.readdir(pending, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const entry of trash) {
      if (!entry.isFile() || !managedName.test(entry.name)) continue;
      const source = path.join(pending, entry.name);
      if (known.has(entry.name)) {
        await fs.copyFile(source, path.join(directory, entry.name), fs.constants.COPYFILE_EXCL).catch(error => { if (error.code !== 'EEXIST') throw error; });
      }
      await fs.unlink(source);
    }
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && managedName.test(entry.name) && !known.has(entry.name)) {
        const quarantine = path.join(directory, '.recovered-orphans');
        await fs.mkdir(quarantine, { recursive: true, mode: 0o700 });
        await fs.rename(path.join(directory, entry.name), path.join(quarantine, `${crypto.randomUUID()}-${entry.name}`));
        console.warn('Unregistered image moved to .recovered-orphans; retained in quota.');
      }
    }
    await client.query('COMMIT');
    invalidateLibraryUsage();
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
}

export async function deleteImage(id, workspace) {
  const client = await pool.connect();
  const directory = mediaDirectoryFor(workspace);
  let original;
  let trash;
  let committed = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`media:${workspace}`]);
    const { rows: [image] } = await client.query('SELECT stored_name, original_name FROM media_files WHERE id=$1 AND workspace=$2 FOR UPDATE', [id, workspace]);
    if (!image) { await client.query('ROLLBACK'); return null; }
    original = path.join(directory, image.stored_name);
    const trashDirectory = path.join(directory, '.pending-delete');
    await fs.mkdir(trashDirectory, { recursive: true, mode: 0o700 });
    trash = path.join(trashDirectory, image.stored_name);
    try { await fs.rename(original, trash); } catch (error) { if (error.code !== 'ENOENT') throw error; trash = null; }
    await client.query('DELETE FROM media_files WHERE id=$1 AND workspace=$2', [id, workspace]);
    await client.query('COMMIT'); committed = true;
    invalidateLibraryUsage(); forgetThumbnail(image.stored_name);
    if (trash) await fs.unlink(trash).catch(error => console.error('Deferred media cleanup:', error.code));
    return image;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (trash && !committed) await fs.rename(trash, original).catch(() => {});
    throw error;
  } finally { client.release(); }
}
