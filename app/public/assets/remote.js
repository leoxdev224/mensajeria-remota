import RFB from '/vendor/novnc/core/rfb.js';

const canvas = document.querySelector('#remote-canvas');
const overlay = document.querySelector('#remote-overlay');
const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
const workspace = new URLSearchParams(location.search).get('workspace') || 'main';
let rfb = null;
let reconnectTimer = null;

function connectRemote() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (rfb) return;

  canvas.replaceChildren();
  overlay.hidden = false;
  overlay.textContent = 'Conectando al escritorio…';

  const connection = new RFB(canvas, `${protocol}://${location.host}/remote/ws?workspace=${encodeURIComponent(workspace)}`, { shared: true, credentials: { password: '' } });
  rfb = connection;
  connection.scaleViewport = true;
  connection.resizeSession = false;
  connection.viewOnly = true;

  connection.addEventListener('connect', () => {
    if (rfb !== connection) return;
    overlay.hidden = true;
    applyControl();
  });
  connection.addEventListener('disconnect', () => {
    if (rfb !== connection) return;
    rfb = null;
    overlay.hidden = false;
    overlay.textContent = 'Reconectando al escritorio…';
    reconnectTimer = setTimeout(connectRemote, 1_500);
  });
}

async function applyControl() {
  try {
    const response = await fetch(`/api/control?workspace=${encodeURIComponent(workspace)}`);
    if (response.status === 401 || response.status === 403) { window.top.location.assign('/login'); return; }
    const state = await response.json();
    if (rfb) rfb.viewOnly = !state.canControl;
    if (!state.canControl && !overlay.hidden) overlay.textContent = state.controllerUsername ? `${state.controllerUsername} tiene el control. Estás observando.` : 'Modo observación. Tomá el control desde el panel.';
  } catch { if (rfb) rfb.viewOnly = true; }
}

connectRemote();
applyControl();
setInterval(applyControl, 2_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !rfb) connectRemote();
});
window.addEventListener('pageshow', () => {
  if (!rfb) connectRemote();
});
