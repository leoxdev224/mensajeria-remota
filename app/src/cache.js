// For non-sensitive derived data only. Never use this for sessions or leases.
export class SnapshotCache {
  constructor(ttlMs, maxEntries = 8) { this.ttlMs = ttlMs; this.maxEntries = maxEntries; this.entries = new Map(); }
  get(key, load) {
    const existing = this.entries.get(key);
    if (existing && (existing.pending || existing.expires > Date.now())) return existing.promise;
    if (this.entries.size >= this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    const entry = { pending: true, expires: 0 };
    entry.promise = Promise.resolve().then(load).then(value => {
      entry.pending = false; entry.expires = Date.now() + this.ttlMs;
      return value;
    }, error => { if (this.entries.get(key) === entry) this.entries.delete(key); throw error; });
    this.entries.set(key, entry);
    return entry.promise;
  }
  invalidate(key) { this.entries.delete(key); }
}
