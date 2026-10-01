const BUTTONS = new Set(['none', 'left', 'middle', 'right', 'back', 'forward']);
const KEY_TYPES = new Set(['keyDown', 'keyUp', 'rawKeyDown']);

export function normalizeMouseMessage(message, width, height) {
  const eventTypes = new Set(['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseWheel']);
  if (!eventTypes.has(message.eventType)) return null;
  const x = Math.max(0, Math.min(width, Number(message.x) || 0));
  const y = Math.max(0, Math.min(height, Number(message.y) || 0));
  const button = BUTTONS.has(message.button) ? message.button : 'none';
  return {
    type: message.eventType,
    x,
    y,
    button,
    buttons: Math.max(0, Number(message.buttons) || 0),
    clickCount: message.eventType === 'mousePressed' || message.eventType === 'mouseReleased' ? 1 : 0,
    deltaX: message.eventType === 'mouseWheel' ? Number(message.deltaX) || 0 : 0,
    deltaY: message.eventType === 'mouseWheel' ? Number(message.deltaY) || 0 : 0,
    modifiers: Math.max(0, Number(message.modifiers) || 0)
  };
}

export function normalizeKeyMessage(message) {
  if (!KEY_TYPES.has(message.eventType)) return null;
  const key = String(message.key || '').slice(0, 64);
  const code = String(message.code || '').slice(0, 64);
  const virtualKey = Math.max(0, Number(message.windowsVirtualKeyCode) || 0);
  const printable = message.eventType === 'keyDown' && key.length === 1 && !(Number(message.modifiers) & 7);
  return {
    type: message.eventType,
    key,
    code,
    text: printable ? key : '',
    unmodifiedText: printable ? key : '',
    windowsVirtualKeyCode: virtualKey,
    nativeVirtualKeyCode: virtualKey,
    modifiers: Math.max(0, Number(message.modifiers) || 0),
    autoRepeat: Boolean(message.repeat)
  };
}
