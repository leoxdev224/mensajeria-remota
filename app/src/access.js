export const ROLES = ['admin', 'cashier'];
export const WORKSPACES = ['main'];
export const SERVICES = Object.freeze({
  whatsapp: { title: 'WhatsApp', workspace: 'main' },
  telegram: { title: 'Telegram', workspace: 'main' },
  textos: { title: 'Textos', workspace: 'main' },
  whatsapp2: { title: 'WhatsApp Publi', workspace: 'main' }
});
export function canAccessWorkspace(role, workspace) {
  return WORKSPACES.includes(workspace) && ROLES.includes(role);
}
export function defaultWorkspace() { return 'main'; }
export function allowedServices(role) {
  return Object.fromEntries(Object.entries(SERVICES).filter(([, service]) => canAccessWorkspace(role, service.workspace)));
}
export function normalizeUuid(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value) ? value.toLowerCase() : null;
}
export function validPassword(value) {
  return typeof value === 'string' && value.length >= 12 && Buffer.byteLength(value, 'utf8') <= 72;
}
