const pendingForms = new WeakSet();
export async function runFormAction(form, action) {
  if (pendingForms.has(form)) return;
  pendingForms.add(form);
  const button = form.querySelector('button[type="submit"], button:not([type])');
  const wasDisabled = button?.disabled;
  if (button) button.disabled = true;
  try { return await action(); }
  finally { pendingForms.delete(form); if (button) button.disabled = wasDisabled; }
}

export function createPoller(task, interval, enabled = () => true, clock = globalThis) {
  let active = false; let running = false; let timer;
  async function tick() {
    if (!active || running) return;
    running = true;
    try { if (enabled()) await task(); } catch { /* The next poll retries; tasks own their error UI. */ }
    finally { running = false; if (active) timer = clock.setTimeout(tick, interval); }
  }
  return {
    start() { if (active) return; active = true; tick(); },
    stop() { active = false; clock.clearTimeout(timer); }
  };
}

const lists = new WeakMap();
export function renderKeyed(list, items, create, { key = item => item.id, signature = item => JSON.stringify(item), empty = null } = {}) {
  let previous = lists.get(list);
  if (!previous) { previous = new Map(); lists.set(list, previous); }
  if (!items.length) {
    if (previous.size || !list.firstChild) list.replaceChildren(...(empty ? [empty()] : []));
    previous.clear(); return;
  }
  const wanted = new Set(items.map(key));
  for (const [id, row] of previous) if (!wanted.has(id)) { row.node.remove(); previous.delete(id); }
  if (!previous.size) {
    const fragment = list.ownerDocument.createDocumentFragment();
    for (const item of items) {
      const id = key(item); const node = create(item);
      previous.set(id, { node, signature: signature(item) }); fragment.append(node);
    }
    list.replaceChildren(fragment); return;
  }
  items.forEach((item, index) => {
    const id = key(item); const value = signature(item);
    let row = previous.get(id);
    if (!row || row.signature !== value) {
      const node = create(item);
      if (row) row.node.replaceWith(node);
      row = { node, signature: value }; previous.set(id, row);
    }
    if (list.children[index] !== row.node) list.insertBefore(row.node, list.children[index] || null);
  });
}
