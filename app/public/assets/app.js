const state = { user: null, control: null, images: [], imageUsage: null, sessions: [], recoveryCodes: [], activeApp: 'whatsapp', drawer: null };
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
  const apps = {
    whatsapp: { title: 'WhatsApp 1', dot: 'whatsapp-dot' },
    whatsapp2: { title: 'WhatsApp 2', dot: 'whatsapp2-dot' },
    telegram: { title: 'Telegram', dot: 'telegram-dot' },
    textos: { title: 'Textos', dot: 'textos-dot' }
  };
  const active = apps[state.activeApp] || apps.whatsapp;
  $('#active-app-title').textContent = active.title;
  $('#active-app-dot').className = `active-app-dot ${active.dot}`;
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
  $('#security-view').hidden = state.drawer !== 'security';
  $('#drawer-title').textContent = ({ admin: 'Administración', security: 'Seguridad', library: 'Biblioteca' })[state.drawer] || 'Herramientas';
  document.querySelectorAll('[data-drawer]').forEach((button) => button.classList.toggle('active', button.dataset.drawer === state.drawer));
  if (state.drawer === 'security') refreshSecurity().catch((error) => alert(error.message));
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
    const tags = element.querySelector('.image-tags');
    const pathLabel = element.querySelector('code');
    const copy = element.querySelector('.copy-path');
    const deleteButton = element.querySelector('.delete-image');
    const editTags = element.querySelector('.edit-tags');
    const remotePath = `/shared/images/${image.stored_name}`;
    preview.href = `/api/images/${image.id}/content`;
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
    if (state.user.role === 'admin') {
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
      if (user.hasTotp) {
        const resetMfa = document.createElement('button');
        resetMfa.className = 'button small danger';
        resetMfa.textContent = 'MFA';
        resetMfa.title = 'Restablecer MFA y cerrar sus sesiones';
        resetMfa.addEventListener('click', async () => {
          if (!confirm(`¿Restablecer MFA para ${user.username}? Se cerrarán sus sesiones activas.`)) return;
          try { await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: JSON.stringify({ resetMfa: true }) }); await refreshAdmin(); } catch (error) { alert(error.message); }
        });
        actions.append(resetMfa);
      }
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
    meta.textContent = `${formatDate(session.last_seen_at)} · ${session.user_agent || 'Navegador no identificado'}`;
    details.append(title, meta);
    row.append(details);
    if (!session.current) {
      const revoke = document.createElement('button');
      revoke.className = 'button small danger';
      revoke.textContent = 'Revocar';
      revoke.addEventListener('click', async () => {
        try { await api(`/api/sessions/${session.id}`, { method: 'DELETE' }); await refreshSecurity(); } catch (error) { alert(error.message); }
      });
      row.append(revoke);
    }
    list.append(row);
  }
}

function renderSecurity() {
  $('#mfa-status').textContent = state.user.hasTotp ? 'MFA activado' : 'MFA desactivado';
  $('#mfa-description').textContent = state.user.hasTotp
    ? 'Tu cuenta exige un código TOTP o un código de recuperación al ingresar.'
    : 'Activá MFA para proteger tu contraseña con un segundo factor.';
  $('#start-mfa').hidden = state.user.hasTotp;
  $('#disable-mfa-form').hidden = !state.user.hasTotp;
  renderSessions();
}

async function refreshSecurity() {
  const [me, sessions] = await Promise.all([api('/api/me'), api('/api/sessions')]);
  state.user = me.user;
  state.sessions = sessions.sessions;
  renderSecurity();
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
let imageSearchTimer;
$('#image-search').addEventListener('input', () => {
  clearTimeout(imageSearchTimer);
  imageSearchTimer = setTimeout(() => refreshImages().catch((error) => alert(error.message)), 250);
});
$('#refresh-admin').addEventListener('click', () => refreshAdmin().catch((error) => alert(error.message)));
$('#refresh-security').addEventListener('click', () => refreshSecurity().catch((error) => alert(error.message)));
$('#start-mfa').addEventListener('click', async () => {
  try {
    const enrollment = await api('/api/mfa/enroll/start', { method: 'POST' });
    $('#mfa-qr').src = enrollment.qrDataUrl;
    $('#mfa-secret').textContent = enrollment.secret;
    $('#mfa-enrollment').hidden = false;
    $('#recovery-codes').hidden = true;
  } catch (error) { alert(error.message); }
});
$('#confirm-mfa-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = new FormData(event.currentTarget).get('code');
  try {
    const result = await api('/api/mfa/enroll/confirm', { method: 'POST', body: JSON.stringify({ code }) });
    state.recoveryCodes = result.recoveryCodes;
    state.user.hasTotp = true;
    $('#mfa-enrollment').hidden = true;
    $('#recovery-code-list').textContent = state.recoveryCodes.join('\n');
    $('#recovery-codes').hidden = false;
    event.currentTarget.reset();
    await refreshSecurity();
  } catch (error) { alert(error.message); }
});
$('#copy-recovery-codes').addEventListener('click', async () => {
  await navigator.clipboard.writeText(state.recoveryCodes.join('\n')).catch(() => {});
  $('#copy-recovery-codes').textContent = 'Copiados';
});
$('#disable-mfa-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!confirm('¿Desactivar MFA para tu cuenta?')) return;
  const body = Object.fromEntries(new FormData(event.currentTarget));
  try {
    await api('/api/mfa/disable', { method: 'POST', body: JSON.stringify(body) });
    state.user.hasTotp = false;
    state.recoveryCodes = [];
    $('#recovery-codes').hidden = true;
    event.currentTarget.reset();
    await refreshSecurity();
  } catch (error) { alert(error.message); }
});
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
