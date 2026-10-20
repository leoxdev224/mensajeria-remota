import RFB from '/vendor/novnc/core/rfb.js';
import { createPoller } from './ui-utils.js';

const canvas = document.querySelector('#remote-canvas');
const overlay = document.querySelector('#remote-overlay');
const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
const workspace = new URLSearchParams(location.search).get('workspace') || 'main';
let rfb = null;
let reconnectTimer = null;
let control = { canControl: false };
let controlReceivedAt = 0;
const embedded = window.parent !== window;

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
    requestControl();
  });
  connection.addEventListener('disconnect', () => {
    if (rfb !== connection) return;
    rfb = null;
    overlay.hidden = false;
    overlay.textContent = 'Reconectando al escritorio…';
    reconnectTimer = setTimeout(connectRemote, 1_500);
  });
}

function applyControl() {
  const fresh = Date.now() - controlReceivedAt < 6000;
  if (rfb) rfb.viewOnly = !(fresh && control.canControl);
}

async function requestControl() {
  if (embedded) {
    window.parent.postMessage({ type: 'messenger-control-request', workspace }, location.origin);
    return;
  }
  try {
    const response = await fetch(`/api/control?workspace=${encodeURIComponent(workspace)}`);
    if (response.status === 401 || response.status === 403) { window.top.location.assign('/login'); return; }
    control = await response.json(); controlReceivedAt = Date.now(); applyControl();
  } catch { control = { canControl: false }; applyControl(); }
}

window.addEventListener('message', event => {
  if (!embedded || event.origin !== location.origin || event.source !== window.parent) return;
  if (event.data?.type !== 'messenger-control' || event.data.workspace !== workspace) return;
  control = event.data.control || { canControl: false }; controlReceivedAt = Date.now(); applyControl();
});

connectRemote();
requestControl();
// Embedded viewers use the parent's single poll. Standalone /remote retains
// its own check. Missing parent updates always return the client to view-only.
const controlPoller = createPoller(embedded ? applyControl : requestControl, 2000);
controlPoller.start();
window.addEventListener('pagehide', () => { controlPoller.stop(); clearTimeout(reconnectTimer); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !rfb) connectRemote();
});
window.addEventListener('pageshow', () => {
  controlPoller.start(); requestControl();
  if (!rfb) connectRemote();
});
