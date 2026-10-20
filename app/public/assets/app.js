import { runFormAction, createPoller, renderKeyed } from './ui-utils.js';

const state = { user: null, control: null, images: [], imageUsage: null, sessions: [], activeApp: 'whatsapp', workspace: 'main', drawer: null, reopeningTexts: false, imagePage: 1, imageHasMore: false, libraryLoaded: false };
const $ = (selector) => document.querySelector(selector);
const dateFormatter = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short' });
let controlRequest;
let controlCheckedAt = 0;
let appsRequest;
let renderedApp;
let imageRequestId = 0;
let imageController;
let imageLoading = false;

async function api(path, options = {}) {
  if (/^\/api\/(apps|control|images)(\/|\?|$)/.test(path)) {
    const url = new URL(path, location.origin);
    url.searchParams.set('workspace', state.workspace);
    path = url.pathname + url.search;
  }
  const response = await fetch(path, {
    ...options,
    headers: { ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(options.headers || {}) }
  });
  if (response.status === 401) { location.assign('/login'); throw new Error('Tu sesión venció.'); }
  const payload = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || 'No se pudo completar la acción.');
  if (path.startsWith('/api/control') && typeof payload?.canControl === 'boolean') controlCheckedAt = Date.now();
  return payload;
}

function formatDate(value) {
  return dateFormatter.format(new Date(value));
}

function formatBytes(value) {
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function showServiceMessage(message) {
  const element = $('#service-message');
  element.textContent = message;
  element.hidden = !message;
  if (message) setTimeout(() => { if (element.textContent === message) element.hidden = true; }, 4_000);
}

function renderActiveApp() {
  if (renderedApp === state.activeApp) return;
  renderedApp = state.activeApp;
  const apps = {
    whatsapp: { title: 'WhatsApp', dot: 'whatsapp-dot' },
    whatsapp2: { title: 'WhatsApp Publi', dot: 'whatsapp2-dot' },
    telegram: { title: 'Telegram', dot: 'telegram-dot' },
    textos: { title: 'Textos', dot: 'textos-dot' }
  };
  const active = apps[state.activeApp] || apps.whatsapp;
  $('#active-app-title').textContent = active.title;
  $('#active-app-dot').className = `active-app-dot ${active.dot}`;
  document.querySelectorAll('[data-service]').forEach((button) => {
    const selected = button.dataset.service === state.activeApp;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

async function refreshApps() {
  if (appsRequest) return appsRequest;
  appsRequest = (async () => {
    const apps = await api('/api/apps');
    if (apps.active) state.activeApp = apps.active;
    document.querySelectorAll('[data-service]').forEach(button => {
      const disabled = apps.available?.[button.dataset.service] === false;
      if (button.disabled !== disabled) button.disabled = disabled;
    });
    renderActiveApp();
  })();
  try { return await appsRequest; } finally { appsRequest = null; }
}

async function activateApp(service) {
  const target = state.user.services[service];
  if (!target) return;
  if (target.workspace !== state.workspace) {
    if (state.control?.canControl) await api('/api/control/release', { method: 'POST' });
    state.workspace = target.workspace;
    state.activeApp = service;
    $('#remote-frame').src = `/remote?workspace=${state.workspace}`;
    await Promise.all([refreshControl(), refreshImages(), refreshApps()]);
    if (!state.control?.canControl) showServiceMessage('Este espacio está listo. Elegí Empezar a usar para controlarlo.');
    return;
  }
  if (service === state.activeApp) return;
  try {
    const result = await api(`/api/apps/${service}/activate`, { method: 'POST' });
    state.activeApp = result.active;
    renderActiveApp();
  } catch (error) {
    showServiceMessage(error.message);
    await refreshControl().catch(() => {});
  }
}

function openDrawer(name) {
  const drawer = $('#tool-drawer');
  const sameDrawer = state.drawer === name && !drawer.hidden;
  state.drawer = sameDrawer ? null : name;
  drawer.hidden = !state.drawer;
  $('#library-view').hidden = state.drawer !== 'library';
  $('#admin-view').hidden = state.drawer !== 'admin';
  $('#security-view').hidden = state.drawer !== 'security';
  $('#drawer-title').textContent = ({ admin: 'Tu equipo', security: 'Tus accesos', library: 'Biblioteca' })[state.drawer] || 'Herramientas';
  document.querySelectorAll('[data-drawer]').forEach((button) => button.classList.toggle('active', button.dataset.drawer === state.drawer));
  if (state.drawer === 'security') refreshSecurity().catch((error) => alert(error.message));
  if (state.drawer === 'library' && (!state.libraryLoaded || Date.now() - (state.libraryLoadedAt || 0) > 5000)) refreshImages().catch(error => alert(error.message));
  if (state.drawer === 'admin') refreshAdmin().catch(error => alert(error.message));
}

function renderControl() {
  publishControl();
  const control = state.control;
  const status = $('#remote-status');
  const request = $('#request-control');
  const release = $('#release-control');
  const takeover = $('#takeover-control');
  const reopen = $('#reopen-texts');
  reopen.hidden = !state.user?.services?.textos;
  reopen.disabled = !control?.canControl || state.reopeningTexts;
  reopen.textContent = state.reopeningTexts ? 'Reabriendo…' : 'Reabrir PDF';
  reopen.title = control?.canControl ? 'Volver a abrir el PDF original sin cerrar WhatsApp ni Telegram' : 'Elegí Empezar a usar para reabrir el PDF';
  if (control?.canControl) {
    status.textContent = 'Estás al mando';
    status.className = 'status-own';
    request.hidden = true; release.hidden = false; takeover.hidden = true;
  } else if (control?.controllerUsername) {
    status.textContent = `${control.controllerUsername} está usando la cuenta`;
    status.className = 'status-view';
    request.hidden = false; release.hidden = true;
    takeover.hidden = state.user.role !== 'admin';
  } else {
    status.textContent = 'Todo listo para empezar';
    status.className = 'status-idle';
    request.hidden = false; release.hidden = true; takeover.hidden = true;
  }
}

function publishControl() {
  const frame = $('#remote-frame');
  const fresh = Date.now() - controlCheckedAt < 6000;
  frame?.contentWindow?.postMessage({
    type: 'messenger-control', workspace: state.workspace,
    control: fresh ? state.control : { canControl: false }
  }, location.origin);
}

async function refreshControl() {
  if (controlRequest) return controlRequest;
  controlRequest = (async () => {
    try { state.control = await api('/api/control'); }
    catch (error) { state.control = { canControl: false }; renderControl(); throw error; }
    renderControl();
  })();
  try { return await controlRequest; } finally { controlRequest = null; }
}

function renderImages() {
  const list = $('#image-list');
  const template = $('#image-template');
  renderKeyed(list, state.images, image => {
    const element = template.content.cloneNode(true).firstElementChild;
    const preview = element.querySelector('.image-preview');
    const img = element.querySelector('img');
    const name = element.querySelector('strong');
    const meta = element.querySelector('.image-meta');
    const tags = element.querySelector('.image-tags');
    const pathLabel = element.querySelector('code');
    const copy = element.querySelector('.copy-path');
    const deleteButton = element.querySelector('.delete-image');
    const editTags = element.querySelector('.edit-tags');
    const remotePath = `/shared/images/${image.stored_name}`;
    preview.href = `/api/images/${image.id}/content?workspace=${state.workspace}`;
    img.src = preview.href + '&thumbnail=1';
    img.loading = 'lazy'; img.decoding = 'async'; img.width = 52; img.height = 52;
    img.alt = image.original_name;
    name.textContent = image.original_name;
    meta.textContent = `${formatBytes(Number(image.bytes))} · ${image.uploaded_by} · ${formatDate(image.created_at)}`;
    tags.textContent = image.tags?.length ? image.tags.map((tag) => `#${tag}`).join(' ') : 'Sin etiquetas';
    pathLabel.textContent = remotePath;
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(remotePath).catch(() => {});
      copy.textContent = 'Copiada';
      setTimeout(() => { copy.textContent = 'Copiar ruta'; }, 1500);
    });
    if (state.user.canManageMedia) {
      editTags.hidden = false;
      editTags.addEventListener('click', async () => {
        const value = prompt('Etiquetas separadas por coma:', image.tags?.join(', ') || '');
        if (value === null) return;
        try { await api(`/api/images/${image.id}`, { method: 'PATCH', body: JSON.stringify({ tags: value.split(',') }) }); await refreshImages(); } catch (error) { alert(error.message); }
      });
      deleteButton.hidden = false;
      deleteButton.addEventListener('click', async () => {
        if (!confirm(`¿Eliminar ${image.original_name}?`)) return;
        try { await api(`/api/images/${image.id}`, { method: 'DELETE' }); await refreshImages(); } catch (error) { alert(error.message); }
      });
    }
    return element;
  }, {
    signature: image => JSON.stringify([state.workspace, state.user.canManageMedia, image]),
    empty: () => { const message = document.createElement('p'); message.className = 'empty-state'; message.textContent = 'No hay imágenes para mostrar.'; return message; }
  });
}

function renderImagePagination() {
  $('#image-page').textContent = `Página ${state.imagePage}`;
  $('#images-previous').disabled = imageLoading || state.imagePage <= 1;
  $('#images-next').disabled = imageLoading || !state.imageHasMore;
  $('#image-list').setAttribute('aria-busy', String(imageLoading));
}

async function refreshImages(page = state.imagePage) {
  imageController?.abort();
  const controller = new AbortController(); imageController = controller;
  const requestId = ++imageRequestId;
  const workspace = state.workspace;
  const query = $('#image-search')?.value.trim() || '';
  imageLoading = true; renderImagePagination();
  try {
    const result = await api(`/api/images?page=${page}&q=${encodeURIComponent(query)}`, { signal: controller.signal });
    if (requestId !== imageRequestId || workspace !== state.workspace) return;
    state.images = result.images; state.imageUsage = result.usage;
    state.imagePage = result.pagination.page; state.imageHasMore = result.pagination.hasMore;
    state.libraryLoaded = true; state.libraryLoadedAt = Date.now();
    $('#library-usage').textContent = `${state.imageUsage.count}/${state.imageUsage.maxFiles} archivos · ${formatBytes(state.imageUsage.bytes)} de ${formatBytes(state.imageUsage.maxBytes)}`;
    renderImages();
  } catch (error) {
    if (requestId === imageRequestId && error.name !== 'AbortError') throw error;
  } finally {
    if (requestId === imageRequestId) { imageLoading = false; renderImagePagination(); }
  }
}

function renderUsers(users) {
  const list = $('#user-list');
  renderKeyed(list, users, user => {
    const row = document.createElement('div');
    row.className = 'user-row';
    const left = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = user.username;
    const details = document.createElement('span');
    details.textContent = `${({ admin: 'Administrador', cashier: 'Cajero' })[user.role]}${user.enabled ? '' : ' · desactivado'}`;
    left.append(name, details);
    row.append(left);
    if (user.id !== state.user.id) {
      const actions = document.createElement('div');
      actions.className = 'user-actions';
      const toggle = document.createElement('button');
      toggle.className = 'button small';
      toggle.textContent = user.enabled ? 'Desactivar' : 'Activar';
      toggle.addEventListener('click', async () => {
        try { await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !user.enabled }) }); await refreshAdmin(); } catch (error) { alert(error.message); }
      });
      const role = document.createElement('select');
      role.className = 'role-select';
      role.innerHTML = '<option value="cashier">Cajero</option><option value="admin">Admin</option>';
      role.value = user.role;
      role.addEventListener('change', async () => {
        try { await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ role: role.value }) }); await refreshAdmin(); } catch (error) { alert(error.message); role.value = user.role; }
      });
      const reset = document.createElement('button');
      reset.className = 'button small';
      reset.textContent = 'Clave';
      reset.title = 'Restablecer contraseña';
      reset.addEventListener('click', async () => {
        const password = prompt(`Nueva contraseña para ${user.username} (mínimo 12 caracteres):`);
        if (!password) return;
        try { await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ password }) }); alert('Contraseña actualizada.'); } catch (error) { alert(error.message); }
      });
      actions.append(role, toggle, reset);
      row.append(actions);
    }
    return row;
  });
}

function renderAudit(events) {
  const labels = {
    login_succeeded: 'Ingresó a su cuenta', login_failed: 'Intento de ingreso fallido', logout: 'Cerró sesión',
    session_revoked: 'Cerró un acceso', other_sessions_revoked: 'Cerró sus otros accesos',
    remote_control_acquired: 'Empezó a usar la cuenta', remote_control_taken_over: 'Tomó el control',
    remote_control_released: 'Dejó de usar la cuenta', remote_app_activated: 'Cambió de conversación',
    remote_view_started: 'Abrió la bandeja compartida', remote_texts_reopened: 'Volvió a abrir el PDF de textos', image_uploaded: 'Subió una imagen',
    image_tags_updated: 'Editó las etiquetas de una imagen', image_deleted: 'Eliminó una imagen',
    user_created: 'Agregó una persona al equipo', user_updated: 'Actualizó una cuenta'
  };
  const list = $('#audit-list');
  renderKeyed(list, events, event => {
    const row = document.createElement('div');
    row.className = 'audit-row';
    row.textContent = `${formatDate(event.created_at)} · ${event.username || 'Sistema'} · ${labels[event.event_type] || event.event_type.replaceAll('_', ' ')}`;
    return row;
  });
}

async function refreshAdmin() {
  const [users, audit] = await Promise.all([api('/api/admin/users'), api('/api/admin/audit')]);
  renderUsers(users.users); renderAudit(audit.events);
}

function renderSessions() {
  const list = $('#session-list');
  renderKeyed(list, state.sessions, session => {
    const row = document.createElement('div');
    row.className = 'session-row';
    const details = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = session.current ? 'Esta sesión' : 'Otra sesión';
    const meta = document.createElement('span');
    const agent = session.user_agent || '';
    const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Navegador';
    const device = /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iPhone / iPad' : /Windows/.test(agent) ? 'Windows' : /Macintosh/.test(agent) ? 'Mac' : /Linux/.test(agent) ? 'Linux' : '';
    meta.textContent = `${browser}${device ? ` en ${device}` : ''} · Última actividad: ${formatDate(session.last_seen_at)}`;
    details.append(title, meta);
    row.append(details);
    if (!session.current) {
      const revoke = document.createElement('button');
      revoke.className = 'button small danger';
      revoke.textContent = 'Cerrar acceso';
      revoke.addEventListener('click', async () => {
        try { await api(`/api/sessions/${session.id}`, { method: 'DELETE' }); await refreshSecurity(); } catch (error) { alert(error.message); }
      });
      row.append(revoke);
    }
    return row;
  });
}

async function refreshSecurity() {
  const sessions = await api('/api/sessions');
  state.sessions = sessions.sessions;
  renderSessions();
}

$('#request-control').addEventListener('click', async () => {
  try {
    state.control = await api('/api/control/request', { method: 'POST' }); renderControl();
    const result = await api(`/api/apps/${state.activeApp}/activate`, { method: 'POST' });
    state.activeApp = result.active; renderActiveApp();
  } catch (error) { alert(error.message); await refreshControl(); }
});
$('#reopen-texts').addEventListener('click', async () => {
  if (!state.control?.canControl || state.reopeningTexts) return;
  state.reopeningTexts = true;
  renderControl();
  try {
    const result = await api('/api/apps/textos/reopen', { method: 'POST' });
    state.activeApp = result.active;
    renderActiveApp();
    showServiceMessage('El PDF de textos volvió a abrirse.');
    await refreshApps().catch(() => {});
  } catch (error) {
    showServiceMessage(error.message);
    await refreshControl().catch(() => {});
  } finally {
    state.reopeningTexts = false;
    renderControl();
  }
});
document.querySelectorAll('[data-service]').forEach((button) => button.addEventListener('click', () => activateApp(button.dataset.service)));
document.querySelectorAll('[data-drawer]').forEach((button) => button.addEventListener('click', () => openDrawer(button.dataset.drawer)));
$('#close-drawer').addEventListener('click', () => openDrawer(state.drawer));
$('#release-control').addEventListener('click', async () => { state.control = await api('/api/control/release', { method: 'POST' }); renderControl(); });
$('#takeover-control').addEventListener('click', async () => {
  if (!confirm('¿Forzar el control del navegador? La otra persona quedará en modo observación.')) return;
  state.control = await api('/api/control/takeover', { method: 'POST' }); renderControl();
});
$('#refresh-images').addEventListener('click', () => refreshImages().catch((error) => alert(error.message)));
let imageSearchTimer;
$('#image-search').addEventListener('input', () => {
  clearTimeout(imageSearchTimer);
  imageSearchTimer = setTimeout(() => refreshImages(1).catch((error) => alert(error.message)), 250);
});
$('#refresh-admin').addEventListener('click', () => refreshAdmin().catch((error) => alert(error.message)));
$('#refresh-security').addEventListener('click', () => refreshSecurity().catch((error) => alert(error.message)));
$('#revoke-other-sessions').addEventListener('click', async () => {
  if (!confirm('¿Cerrar todas las demás sesiones de tu cuenta?')) return;
  try { await api('/api/sessions/revoke-others', { method: 'POST' }); await refreshSecurity(); } catch (error) { alert(error.message); }
});
$('#upload-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const result = $('#upload-result');
  try {
    await runFormAction(form, async () => {
      const formData = new FormData(form);
      result.textContent = 'Subiendo…';
      const image = await api('/api/images', { method: 'POST', body: formData });
      result.textContent = `Disponible en ${image.remotePath}`;
      form.reset(); state.libraryLoaded = false;
      await refreshImages(1);
    });
  } catch (error) { result.textContent = error.message; }
});

$('#logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.assign('/login'); });
$('#create-user-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    await runFormAction(form, async () => {
      const body = Object.fromEntries(new FormData(form));
      await api('/api/admin/users', { method: 'POST', body: JSON.stringify(body) });
      form.reset(); await refreshAdmin();
    });
  } catch (error) { alert(error.message); }
});

$('#images-previous').addEventListener('click', () => refreshImages(state.imagePage - 1).catch(error => alert(error.message)));
$('#images-next').addEventListener('click', () => refreshImages(state.imagePage + 1).catch(error => alert(error.message)));
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== $('#remote-frame').contentWindow) return;
  if (event.data?.type !== 'messenger-control-request' || event.data.workspace !== state.workspace) return;
  if (Date.now() - controlCheckedAt < 6000) publishControl();
  else refreshControl().catch(() => {});
});
const pollers = [
  createPoller(refreshControl, 2000),
  createPoller(refreshApps, 10000, () => !document.hidden),
  createPoller(async () => {
    const result = await api('/api/control/heartbeat', { method: 'POST' });
    if (!result.canControl) { state.control = { canControl: false }; renderControl(); await refreshControl(); }
  }, 10000, () => !!state.control?.canControl)
];
window.addEventListener('pagehide', () => { pollers.forEach(poller => poller.stop()); imageController?.abort(); });
window.addEventListener('pageshow', () => { if (state.user) pollers.forEach(poller => poller.start()); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.user) { refreshControl().catch(() => {}); refreshApps().catch(() => {}); }
});

async function boot() {
  const me = await api('/api/me');
  state.user = me.user; state.control = me.control; controlCheckedAt = Date.now();
  state.workspace = state.user.workspace;
  state.activeApp = 'whatsapp';
  document.querySelectorAll('[data-service]').forEach(button => { button.hidden = !state.user.services[button.dataset.service]; });
  $('#remote-frame').src = `/remote?workspace=${state.workspace}`;
  $('#identity').textContent = state.user.username;
  $('#identity-avatar').textContent = state.user.username.slice(0, 1).toUpperCase();
  if (state.user.role === 'admin') $('#admin-nav').hidden = false;
  renderControl();
  pollers.forEach(poller => poller.start());
}

boot().catch((error) => { console.error(error); location.assign('/login'); });
