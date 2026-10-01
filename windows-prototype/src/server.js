import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import puppeteer from 'puppeteer';
import { WebSocket, WebSocketServer } from 'ws';
import { normalizeKeyMessage, normalizeMouseMessage } from './input.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectDirectory = path.resolve(here, '..');
const publicDirectory = path.join(projectDirectory, 'public');
const dataDirectory = path.join(projectDirectory, 'data');
const profileDirectory = path.resolve(process.env.WINDOWS_PROTOTYPE_PROFILE_DIR || path.join(dataDirectory, 'chrome-profile'));
const mediaDirectory = path.resolve(process.env.WINDOWS_PROTOTYPE_MEDIA_DIR || path.join(dataDirectory, 'media'));
const host = process.env.WINDOWS_PROTOTYPE_HOST || '127.0.0.1';
const port = boundedInteger('WINDOWS_PROTOTYPE_PORT', 8090, 1, 65535);
const screenWidth = boundedInteger('WINDOWS_PROTOTYPE_WIDTH', 1365, 640, 3840);
const screenHeight = boundedInteger('WINDOWS_PROTOTYPE_HEIGHT', 768, 480, 2160);
const maxUploadMb = boundedInteger('WINDOWS_PROTOTYPE_MAX_UPLOAD_MB', 10, 1, 50);
const services = Object.freeze({
  whatsapp: process.env.WINDOWS_PROTOTYPE_WHATSAPP_URL || 'https://web.whatsapp.com/',
  telegram: process.env.WINDOWS_PROTOTYPE_TELEGRAM_URL || 'https://web.telegram.org/'
});

const app = express();
const server = http.createServer(app);
const wsServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const clients = new Set();
const pages = new Map();
const cdpSessions = new Map();
let browser;
let activeService = 'whatsapp';
let streamedService;
let browserReady = false;
let restarting = false;
let shuttingDown = false;
let profileId;
let profileLaunches = 0;
let pendingAttachment;
let browserUserAgent;

function boundedInteger(name, fallback, minimum, maximum) {
  const value = Number.parseInt(process.env[name] || String(fallback), 10);
  if (!Number.isFinite(value) || value < minimum || value > maximum) throw new Error(`${name} must be from ${minimum} to ${maximum}`);
  return value;
}

function safeOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && Number(url.port || (url.protocol === 'https:' ? 443 : 80)) === port;
  } catch {
    return false;
  }
}

function isAllowedImage(buffer, mimeType) {
  if (mimeType === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mimeType === 'image/jpeg') return buffer[0] === 255 && buffer[1] === 216 && buffer.at(-2) === 255 && buffer.at(-1) === 217;
  if (mimeType === 'image/gif') return ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'));
  if (mimeType === 'image/webp') return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

const extensionFor = (mimeType) => ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[mimeType]);
const upload = multer({
  storage: multer.diskStorage({
    destination: (_request, _file, done) => done(null, mediaDirectory),
    filename: (_request, file, done) => done(null, `${crypto.randomUUID()}${extensionFor(file.mimetype) || ''}`)
  }),
  limits: { fileSize: maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter: (_request, file, done) => done(null, Boolean(extensionFor(file.mimetype)))
});

app.use(express.json({ limit: '32kb' }));
app.use((request, response, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !safeOrigin(request)) return response.status(403).json({ error: 'Origen no permitido.' });
  next();
});
app.use(express.static(publicDirectory, { extensions: ['html'] }));
app.use('/media', express.static(mediaDirectory, { fallthrough: false, index: false }));

app.get('/health', (_request, response) => response.json({ ok: browserReady, browserReady, profileId: profileId || null, activeService }));
app.get('/api/state', async (_request, response) => response.json(await publicState()));
app.get('/api/media', async (_request, response) => {
  const entries = await fs.readdir(mediaDirectory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.endsWith('.json')) continue;
    const metadataPath = path.join(mediaDirectory, `${entry.name}.json`);
    const stat = await fs.stat(path.join(mediaDirectory, entry.name));
    let metadata = { originalName: entry.name };
    try { metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8')); } catch {}
    files.push({ name: entry.name, originalName: metadata.originalName || entry.name, bytes: stat.size, createdAt: stat.birthtime });
  }
  files.sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt));
  response.json({ files });
});

app.post('/api/media', (request, response, next) => upload.single('image')(request, response, (error) => {
  if (!error) return next();
  response.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `La imagen supera ${maxUploadMb} MB.` : 'Archivo no válido.' });
}), async (request, response) => {
  if (!request.file) return response.status(400).json({ error: 'Seleccioná una imagen PNG, JPG, GIF o WebP.' });
  const storedPath = path.join(mediaDirectory, request.file.filename);
  const contents = await fs.readFile(storedPath);
  if (!isAllowedImage(contents, request.file.mimetype)) {
    await fs.unlink(storedPath).catch(() => {});
    return response.status(400).json({ error: 'El contenido no coincide con una imagen permitida.' });
  }
  const originalName = path.basename(request.file.originalname).slice(0, 255);
  await fs.writeFile(`${storedPath}.json`, JSON.stringify({ originalName, mimeType: request.file.mimetype }), 'utf8');
  response.status(201).json({ name: request.file.filename, originalName });
});

app.post('/api/attachments/arm', async (request, response) => {
  const service = request.body?.service;
  const name = path.basename(String(request.body?.name || ''));
  if (!services[service]) return response.status(400).json({ error: 'Servicio no válido.' });
  const filePath = path.join(mediaDirectory, name);
  try { if (!(await fs.stat(filePath)).isFile()) throw new Error('not a file'); } catch { return response.status(404).json({ error: 'Imagen no encontrada.' }); }
  pendingAttachment = { service, filePath, expiresAt: Date.now() + 120_000 };
  broadcastNotice('Adjunto preparado durante dos minutos. Abrí ahora el selector dentro del servicio.');
  response.status(204).end();
});

app.post('/api/browser/restart', (_request, response) => {
  if (restarting) return response.status(409).json({ error: 'Chrome ya se está reiniciando.' });
  response.status(202).json({ restarting: true });
  restartBrowser().catch((error) => {
    console.error('Browser restart failed', error);
    broadcastNotice(`No se pudo reiniciar Chrome: ${error.message}`, 'error');
  });
});

app.use((error, _request, response, _next) => {
  console.error(error);
  response.status(500).json({ error: 'Error inesperado del prototipo.' });
});

async function publicState() {
  const pageState = {};
  for (const [service, page] of pages) pageState[service] = { url: page.url() };
  return { browserReady, activeService, profileId, profileReused: profileLaunches > 1, profileLaunches, width: screenWidth, height: screenHeight, pages: pageState };
}

function sendJson(client, payload) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(payload));
}

async function broadcastState() {
  const state = await publicState();
  for (const client of clients) sendJson(client, { type: 'state', state });
}

function broadcastNotice(message, level = 'info') {
  for (const client of clients) sendJson(client, { type: 'notice', message, level });
}

function broadcastFrame(data) {
  const frame = Buffer.from(data, 'base64');
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 2 * 1024 * 1024) client.send(frame, { binary: true });
  }
}

async function configurePage(service, page) {
  await page.setUserAgent(browserUserAgent);
  await page.setViewport({ width: screenWidth, height: screenHeight, deviceScaleFactor: 1 });
  const cdp = await page.createCDPSession();
  await cdp.send('Page.enable');
  cdp.on('Page.screencastFrame', async (event) => {
    if (streamedService === service) broadcastFrame(event.data);
    await cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
  });
  page.on('filechooser', async (chooser) => {
    const attachment = pendingAttachment;
    pendingAttachment = undefined;
    if (!attachment || attachment.expiresAt < Date.now() || attachment.service !== service) {
      await chooser.cancel().catch(() => {});
      broadcastNotice('Primero prepará una imagen desde la biblioteca y repetí el adjunto.', 'error');
      return;
    }
    await chooser.accept([attachment.filePath]);
    broadcastNotice('La imagen fue entregada al selector del navegador.');
  });
  page.on('framenavigated', () => broadcastState().catch(() => {}));
  pages.set(service, page);
  cdpSessions.set(service, cdp);
}

async function stopStreaming() {
  if (!streamedService) return;
  const previous = cdpSessions.get(streamedService);
  streamedService = undefined;
  if (previous) await previous.send('Page.stopScreencast').catch(() => {});
}

async function startStreaming(service = activeService) {
  if (!browserReady || clients.size === 0 || !cdpSessions.has(service)) return;
  await stopStreaming();
  activeService = service;
  await pages.get(service).bringToFront();
  streamedService = service;
  await cdpSessions.get(service).send('Page.startScreencast', {
    format: 'jpeg', quality: 72, maxWidth: screenWidth, maxHeight: screenHeight, everyNthFrame: 1
  });
  await broadcastState();
}

async function installProfileProbe() {
  const probe = await browser.newPage();
  await probe.goto(`http://${host}:${port}/probe.html`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  const candidate = crypto.randomUUID();
  const profileProbe = await probe.evaluate((newId) => {
    const key = 'shared-messenger-windows-profile-id';
    let stored;
    try { stored = JSON.parse(localStorage.getItem(key)); } catch {}
    const next = { id: stored?.id || newId, launches: Number(stored?.launches || 0) + 1 };
    localStorage.setItem(key, JSON.stringify(next));
    return next;
  }, candidate);
  profileId = profileProbe.id;
  profileLaunches = profileProbe.launches;
  await probe.close();
}

async function launchBrowser() {
  browserReady = false;
  pages.clear();
  cdpSessions.clear();
  browser = await puppeteer.launch({
    headless: true,
    userDataDir: profileDirectory,
    defaultViewport: { width: screenWidth, height: screenHeight },
    args: [
      `--window-size=${screenWidth},${screenHeight}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    ]
  });
  browserUserAgent = (await browser.userAgent()).replace('HeadlessChrome/', 'Chrome/');
  browser.on('disconnected', () => {
    browserReady = false;
    stopStreaming().catch(() => {});
    broadcastState().catch(() => {});
    if (!restarting && !shuttingDown) setTimeout(() => restartBrowser().catch(console.error), 3000);
  });
  await installProfileProbe();
  const existing = await browser.pages();
  const whatsappPage = existing[0] || await browser.newPage();
  const telegramPage = await browser.newPage();
  await configurePage('whatsapp', whatsappPage);
  await configurePage('telegram', telegramPage);
  await Promise.allSettled([
    whatsappPage.goto(services.whatsapp, { waitUntil: 'domcontentloaded', timeout: 60_000 }),
    telegramPage.goto(services.telegram, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  ]);
  browserReady = true;
  await broadcastState();
  await startStreaming(activeService);
}

async function restartBrowser() {
  if (restarting || shuttingDown) return;
  restarting = true;
  browserReady = false;
  await broadcastState();
  await stopStreaming();
  if (browser) await browser.close().catch(() => {});
  browser = undefined;
  try {
    await launchBrowser();
    broadcastNotice('Chrome reinició y reutilizó el perfil persistente.');
  } finally {
    restarting = false;
  }
}

async function handleClientMessage(client, raw) {
  let message;
  try { message = JSON.parse(String(raw)); } catch { return; }
  if (message.type === 'activate' && services[message.service]) {
    await startStreaming(message.service);
    return;
  }
  const cdp = cdpSessions.get(activeService);
  if (!cdp || !browserReady) return;
  if (message.type === 'mouse') {
    const event = normalizeMouseMessage(message, screenWidth, screenHeight);
    if (event) await cdp.send('Input.dispatchMouseEvent', event);
  }
  if (message.type === 'key') {
    const event = normalizeKeyMessage(message);
    if (event) await cdp.send('Input.dispatchKeyEvent', event);
  }
  if (message.type === 'insertText') await cdp.send('Input.insertText', { text: String(message.text || '').slice(0, 10_000) });
}

server.on('upgrade', (request, socket, head) => {
  if (request.url !== '/stream' || !safeOrigin(request)) return socket.destroy();
  wsServer.handleUpgrade(request, socket, head, (client) => wsServer.emit('connection', client));
});

wsServer.on('connection', async (client) => {
  clients.add(client);
  sendJson(client, { type: 'state', state: await publicState() });
  if (clients.size === 1) await startStreaming(activeService).catch((error) => sendJson(client, { type: 'notice', message: error.message, level: 'error' }));
  client.on('message', (raw, binary) => { if (!binary) handleClientMessage(client, raw).catch((error) => sendJson(client, { type: 'notice', message: error.message, level: 'error' })); });
  client.on('close', () => { clients.delete(client); if (!clients.size) stopStreaming().catch(() => {}); });
});

async function start() {
  await fs.mkdir(profileDirectory, { recursive: true });
  await fs.mkdir(mediaDirectory, { recursive: true });
  await new Promise((resolve) => server.listen(port, host, resolve));
  console.log(`Windows prototype listening on http://${host}:${port}`);
  await launchBrowser();
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; closing Chrome cleanly`);
  await stopStreaming();
  for (const client of clients) client.close();
  if (browser) await browser.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
start().catch((error) => { console.error(error); process.exit(1); });
