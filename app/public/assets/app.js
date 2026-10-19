const state = { user: null, control: null, images: [], imageUsage: null, sessions: [], activeApp: 'whatsapp', workspace: 'main', drawer: null, reopeningTexts: false };
const $ = (selector) => document.querySelector(selector);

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
  if (response.status === 401) return location.assign('/login');
  const payload = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || 'No se pudo completar la acción.');
  return payload;
}

function formatDate(value) {
  return new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(value));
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
  const apps = await api('/api/apps');
  if (apps.active) state.activeApp = apps.active;
  document.querySelectorAll('[data-service]').forEach((button) => {
    button.disabled = apps.available?.[button.dataset.service] === false;
  });
  renderActiveApp();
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
}

function renderControl() {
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

async function refreshControl() {
  state.control = await api('/api/control');
  renderControl();
}

function renderImages() {
  const list = $('#image-list');
  list.innerHTML = '';
  if (!state.images.length) {
    list.innerHTML = '<p class="empty-state">Todavía no hay imágenes en la biblioteca.</p>';
    return;
  }
  const template = $('#image-template');
  for (const image of state.images) {
    const element = template.content.cloneNode(true);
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
    img.src = preview.href;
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
    list.append(element);
  }
}

async function refreshImages() {
  const query = $('#image-search')?.value.trim();
  const result = await api(`/api/images${query ? `?q=${encodeURIComponent(query)}` : ''}`);
  state.images = result.images;
  state.imageUsage = result.usage;
  if ($('#library-usage') && state.imageUsage) {
    $('#library-usage').textContent = `${state.imageUsage.count}/${state.imageUsage.maxFiles} archivos · ${formatBytes(state.imageUsage.bytes)} de ${formatBytes(state.imageUsage.maxBytes)}`;
  }
  renderImages();
}

function renderUsers(users) {
  const list = $('#user-list');
  list.innerHTML = '';
  for (const user of users) {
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
    list.append(row);
  }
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
  list.innerHTML = '';
  for (const event of events) {
    const row = document.createElement('div');
    row.className = 'audit-row';
    row.textContent = `${formatDate(event.created_at)} · ${event.username || 'Sistema'} · ${labels[event.event_type] || event.event_type.replaceAll('_', ' ')}`;
    list.append(row);
  }
}

async function refreshAdmin() {
  const [users, audit] = await Promise.all([api('/api/admin/users'), api('/api/admin/audit')]);
  renderUsers(users.users); renderAudit(audit.events);
}

function renderSessions() {
  const list = $('#session-list');
  list.innerHTML = '';
  for (const session of state.sessions) {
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
    list.append(row);
  }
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
  imageSearchTimer = setTimeout(() => refreshImages().catch((error) => alert(error.message)), 250);
});
$('#refresh-admin').addEventListener('click', () => refreshAdmin().catch((error) => alert(error.message)));
$('#refresh-security').addEventListener('click', () => refreshSecurity().catch((error) => alert(error.message)));
$('#revoke-other-sessions').addEventListener('click', async () => {
  if (!confirm('¿Cerrar todas las demás sesiones de tu cuenta?')) return;
  try { await api('/api/sessions/revoke-others', { method: 'POST' }); await refreshSecurity(); } catch (error) { alert(error.message); }
});
$('#upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const result = $('#upload-result');
  const formData = new FormData(event.currentTarget);
  result.textContent = 'Subiendo…';
  try {
    const image = await api('/api/images', { method: 'POST', body: formData });
    result.textContent = `Disponible en ${image.remotePath}`;
    event.currentTarget.reset();
    await refreshImages();
  } catch (error) { result.textContent = error.message; }
});
$('#logout').addEventListener('click', async () => { await api('/api/logout', { method: 'POST' }); location.assign('/login'); });
$('#create-user-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const body = Object.fromEntries(new FormData(event.currentTarget));
  try { await api('/api/admin/users', { method: 'POST', body: JSON.stringify(body) }); event.currentTarget.reset(); await refreshAdmin(); } catch (error) { alert(error.message); }
});

async function boot() {
  const me = await api('/api/me');
  state.user = me.user; state.control = me.control;
  state.workspace = state.user.workspace;
  state.activeApp = 'whatsapp';
  document.querySelectorAll('[data-service]').forEach(button => { button.hidden = !state.user.services[button.dataset.service]; });
  $('#remote-frame').src = `/remote?workspace=${state.workspace}`;
  $('#identity').textContent = state.user.username;
  $('#identity-avatar').textContent = state.user.username.slice(0, 1).toUpperCase();
  if (state.user.role === 'admin') { $('#admin-nav').hidden = false; await refreshAdmin(); }
  renderControl();
  await Promise.all([refreshImages(), refreshApps()]);
  setInterval(() => refreshControl().catch(() => {}), 5_000);
  setInterval(() => refreshApps().catch(() => {}), 10_000);
  setInterval(async () => {
    if (state.control?.canControl) {
      const result = await api('/api/control/heartbeat', { method: 'POST' }).catch(() => ({ canControl: false }));
      if (!result.canControl) await refreshControl();
    }
  }, 10_000);
}

boot().catch((error) => { console.error(error); location.assign('/login'); });
