const state = { user: null, control: null, images: [], activeApp: 'whatsapp', drawer: null };
const $ = (selector) => document.querySelector(selector);

async function api(path, options = {}) {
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
  const isTelegram = state.activeApp === 'telegram';
  $('#active-app-title').textContent = isTelegram ? 'Telegram' : 'WhatsApp';
  $('#active-app-dot').className = `active-app-dot ${isTelegram ? 'telegram-dot' : 'whatsapp-dot'}`;
  document.querySelectorAll('[data-service]').forEach((button) => button.classList.toggle('active', button.dataset.service === state.activeApp));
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
  $('#drawer-title').textContent = state.drawer === 'admin' ? 'Administración' : 'Biblioteca';
  document.querySelectorAll('[data-drawer]').forEach((button) => button.classList.toggle('active', button.dataset.drawer === state.drawer));
}

function renderControl() {
  const control = state.control;
  const status = $('#remote-status');
  const request = $('#request-control');
  const release = $('#release-control');
  const takeover = $('#takeover-control');
  if (control?.canControl) {
    status.textContent = 'Tenés el control del navegador';
    status.className = 'status-own';
    request.hidden = true; release.hidden = false; takeover.hidden = true;
  } else if (control?.controllerUsername) {
    status.textContent = `${control.controllerUsername} tiene el control · estás observando`;
    status.className = 'status-view';
    request.hidden = false; release.hidden = true;
    takeover.hidden = state.user.role !== 'admin';
  } else {
    status.textContent = 'Nadie controla el navegador';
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
    const pathLabel = element.querySelector('code');
    const copy = element.querySelector('.copy-path');
    const deleteButton = element.querySelector('.delete-image');
    const remotePath = `/shared/images/${image.stored_name}`;
    preview.href = `/api/images/${image.id}/content`;
    img.src = preview.href;
    img.alt = image.original_name;
    name.textContent = image.original_name;
    meta.textContent = `${formatBytes(Number(image.bytes))} · ${image.uploaded_by} · ${formatDate(image.created_at)}`;
    pathLabel.textContent = remotePath;
    copy.addEventListener('click', async () => {
      await navigator.clipboard.writeText(remotePath).catch(() => {});
      copy.textContent = 'Copiada';
      setTimeout(() => { copy.textContent = 'Copiar ruta'; }, 1500);
    });
    if (state.user.role === 'admin') {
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
  state.images = (await api('/api/images')).images;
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
    details.textContent = `${user.role}${user.hasTotp ? ' · MFA' : ''}${user.enabled ? '' : ' · desactivado'}`;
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
      role.innerHTML = '<option value="operator">Operador</option><option value="admin">Admin</option>';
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
  const list = $('#audit-list');
  list.innerHTML = '';
  for (const event of events) {
    const row = document.createElement('div');
    row.className = 'audit-row';
    row.textContent = `${formatDate(event.created_at)} · ${event.username || 'sistema'} · ${event.event_type}`;
    list.append(row);
  }
}

async function refreshAdmin() {
  const [users, audit] = await Promise.all([api('/api/admin/users'), api('/api/admin/audit')]);
  renderUsers(users.users); renderAudit(audit.events);
}

$('#request-control').addEventListener('click', async () => {
  try { state.control = await api('/api/control/request', { method: 'POST' }); renderControl(); } catch (error) { alert(error.message); await refreshControl(); }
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
$('#refresh-admin').addEventListener('click', () => refreshAdmin().catch((error) => alert(error.message)));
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
  $('#identity').textContent = state.user.username;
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
