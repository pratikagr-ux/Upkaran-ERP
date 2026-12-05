// Stand-in for WhatsApp, used by the tests: records what would be sent.
export function createFakeTransport() {
  const sent = [], statuses = []; let onInbound = null;
  return { sent, statuses, async start(cb) { onInbound = cb; }, async send(phone, text) { sent.push({ phone, text }); }, groups: ['Upkaran Dispatch Group'], async sendToGroup(name, text) { if (!this.groups.includes(name)) throw new Error(`this WhatsApp number is not in a group called "${name}"`); sent.push({ group: name, text }); return name; },
    async sendImage(phone, image, caption) { sent.push({ phone, text: caption, image }); }, async sendDocument(phone, document, fileName, caption) { sent.push({ phone, text: caption, document, fileName }); },
    polls: [], albums: [], labelOps: [], labelsMade: {}, async sendPoll(phone, name, options) { const id = 'P' + (this.polls.length + 1); this.polls.push({ id, phone, name, options }); return id; },
    async sendAlbum(phone, items) { this.albums.push({ phone, n: items.length }); for (const it of items) sent.push({ phone, text: it.caption, image: it.buf, album: true }); return items.map((_, i) => 'A' + this.albums.length + '-' + i); },
    knownLabels() { return Object.fromEntries(Object.entries(this.labelsMade).map(([id, name]) => [id, { name, deleted: false }])); }, async ensureLabel(name) { const f = Object.entries(this.labelsMade).find(([, n]) => n === name); if (f) return f[0]; const id = String(101 + Object.keys(this.labelsMade).length); this.labelsMade[id] = name; return id; }, async labelChat(phone, labelId, on = true) { this.labelOps.push({ phone, labelId, on }); },
    catalog: [], catalogOps: [], async catalogList() { return this.catalog.map(p => ({ ...p })); },
    async catalogSave({ productId, name, description, retailerId, image }) { if (this.catalogFail) throw new Error(this.catalogFail); this.catalogOps.push({ op: productId ? 'update' : 'create', retailerId, name });
      let p = productId && this.catalog.find(x => x.id === productId); if (!p) { p = { id: 'C' + (this.catalogOps.length), retailerId, hidden: false, review: 'PENDING' }; this.catalog.push(p); }
      Object.assign(p, { name, description, image: !!image }); return { id: p.id, review: p.review }; },
    async catalogDelete(ids) { this.catalogOps.push({ op: 'delete', ids }); const n = this.catalog.length; this.catalog = this.catalog.filter(p => !ids.includes(p.id)); return n - this.catalog.length; },
    async sendStatus({ image, caption, jids }) { statuses.push({ image, caption, jids }); }, knownContacts: () => [], saved: new Set(['919800000000']), isSavedContact(ph) { return this.saved.has(ph); }, savedCount() { return this.saved.size; }, async stop() {}, inbound: m => onInbound && onInbound(m) };
}
