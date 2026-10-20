const canvas = document.querySelector('#screen');
const context = canvas.getContext('2d', { alpha: false });
const viewerMessage = document.querySelector('#viewer-message');
const notice = document.querySelector('#notice');
let socket;
let latestFrame;
let drawing = false;
let activeService = 'whatsapp';

function showNotice(message, error = false) {
  notice.hidden = false;
  notice.textContent = message;
  notice.style.background = error ? '#3b2020' : '#17372e';
  notice.style.color = error ? '#ffb3b3' : '#9ff4d2';
}

async function api(pathname, options = {}) {
  const response = await fetch(pathname, { ...options, headers: { Accept: 'application/json', ...(options.headers || {}) } });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(payload?.error || `HTTP ${response.status}`);
  return payload;
}

function send(message) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

async function drawNewestFrame() {
  if (drawing || !latestFrame) return;
  drawing = true;
  const frame = latestFrame;
  latestFrame = null;
  try {
    const bitmap = await createImageBitmap(frame);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    viewerMessage.hidden = true;
  } finally {
    drawing = false;
    if (latestFrame) drawNewestFrame();
  }
}

function connect() {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${scheme}://${location.host}/stream`);
  socket.binaryType = 'blob';
  socket.onopen = () => {
    document.querySelector('#connection').textContent = 'Conectado';
    document.querySelector('#connection').className = 'pill online';
  };
  socket.onclose = () => {
    document.querySelector('#connection').textContent = 'Desconectado';
    document.querySelector('#connection').className = 'pill offline';
    viewerMessage.hidden = false;
    viewerMessage.textContent = 'Reconectando con el Browser Host…';
    setTimeout(connect, 1500);
  };
  socket.onmessage = (event) => {
    if (event.data instanceof Blob) {
      latestFrame = event.data;
      drawNewestFrame();
      return;
    }
    const message = JSON.parse(event.data);
    if (message.type === 'state') renderState(message.state);
    if (message.type === 'notice') showNotice(message.message, message.level === 'error');
  };
}

function renderState(state) {
  activeService = state.activeService;
  document.querySelectorAll('.service').forEach((button) => button.classList.toggle('active', button.dataset.service === activeService));
  document.querySelector('#active-label').textContent = activeService === 'telegram' ? 'Telegram' : 'WhatsApp';
  document.querySelector('#page-url').textContent = state.pages?.[activeService]?.url || 'Cargando…';
  document.querySelector('#browser-status').textContent = state.browserReady ? 'Chrome activo' : 'Chrome reiniciando';
  document.querySelector('#profile-id').textContent = state.profileId || '—';
  document.querySelector('#profile-state').textContent = state.profileReused ? 'Perfil reutilizado tras reinicio' : 'Primera apertura detectada';
}

function coordinates(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: (event.clientX - rect.left) * canvas.width / rect.width, y: (event.clientY - rect.top) * canvas.height / rect.height };
}

const buttonName = (button) => ['left', 'middle', 'right'][button] || 'none';
const modifiers = (event) => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);

canvas.addEventListener('mousemove', (event) => send({ type: 'mouse', eventType: 'mouseMoved', ...coordinates(event), button: 'none', buttons: event.buttons, modifiers: modifiers(event) }));
canvas.addEventListener('mousedown', (event) => { canvas.focus(); send({ type: 'mouse', eventType: 'mousePressed', ...coordinates(event), button: buttonName(event.button), buttons: event.buttons, modifiers: modifiers(event) }); });
canvas.addEventListener('mouseup', (event) => send({ type: 'mouse', eventType: 'mouseReleased', ...coordinates(event), button: buttonName(event.button), buttons: event.buttons, modifiers: modifiers(event) }));
canvas.addEventListener('contextmenu', (event) => event.preventDefault());
canvas.addEventListener('wheel', (event) => { event.preventDefault(); send({ type: 'mouse', eventType: 'mouseWheel', ...coordinates(event), button: 'none', deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiers(event) }); }, { passive: false });
canvas.addEventListener('keydown', (event) => { event.preventDefault(); send({ type: 'key', eventType: 'keyDown', key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers: modifiers(event), repeat: event.repeat }); });
canvas.addEventListener('keyup', (event) => { event.preventDefault(); send({ type: 'key', eventType: 'keyUp', key: event.key, code: event.code, windowsVirtualKeyCode: event.keyCode, modifiers: modifiers(event) }); });
canvas.addEventListener('paste', (event) => { const text = event.clipboardData?.getData('text/plain'); if (text) { event.preventDefault(); send({ type: 'insertText', text: text.slice(0, 10000) }); } });

document.querySelectorAll('.service').forEach((button) => button.addEventListener('click', () => send({ type: 'activate', service: button.dataset.service })));
document.querySelector('#restart-browser').addEventListener('click', async () => {
  if (!confirm('¿Reiniciar Chrome para comprobar que el perfil persiste?')) return;
  try { await api('/api/browser/restart', { method: 'POST' }); showNotice('Chrome se está reiniciando.'); } catch (error) { showNotice(error.message, true); }
});

async function loadMedia() {
  try {
    const { files } = await api('/api/media');
    const list = document.querySelector('#media-list');
    list.replaceChildren();
    for (const file of files) {
      const card = document.createElement('div');
      card.className = 'media-card';
      const image = document.createElement('img');
      image.src = `/media/${encodeURIComponent(file.name)}`;
      image.alt = '';
      const details = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = file.originalName;
      const size = document.createElement('small');
      size.textContent = `${Math.ceil(file.bytes / 1024)} KB`;
      const arm = document.createElement('button');
      arm.type = 'button';
      arm.textContent = 'Preparar adjunto';
      arm.addEventListener('click', async () => {
        try {
          await api('/api/attachments/arm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: file.name, service: activeService }) });
          showNotice(`${file.originalName} preparado. Abrí ahora el adjunto dentro de ${activeService === 'telegram' ? 'Telegram' : 'WhatsApp'}.`);
        } catch (error) { showNotice(error.message, true); }
      });
      details.append(name, size, arm);
      card.append(image, details);
      list.append(card);
    }
    if (!files.length) list.textContent = 'Todavía no hay imágenes.';
  } catch (error) { showNotice(error.message, true); }
}

document.querySelector('#upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const element = event.currentTarget;
  const button = element.querySelector('button');
  if (button.disabled) return;
  const form = new FormData(element);
  button.disabled = true;
  try {
    await api('/api/media', { method: 'POST', body: form });
    element.reset();
    showNotice('Imagen agregada a la biblioteca local.');
    await loadMedia();
  } catch (error) { showNotice(error.message, true); }
  finally { button.disabled = false; }
});
document.querySelector('#refresh-media').addEventListener('click', loadMedia);

connect();
loadMedia();
