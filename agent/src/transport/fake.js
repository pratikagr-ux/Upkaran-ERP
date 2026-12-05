// Stand-in for WhatsApp, used by the tests: records what would be sent.
export function createFakeTransport() {
  const sent = [], statuses = []; let onInbound = null;
  return { sent, statuses, async start(cb) { onInbound = cb; }, async send(phone, text) { sent.push({ phone, text }); }, groups: ['Upkaran Dispatch Group'], async sendToGroup(name, text) { if (!this.groups.includes(name)) throw new Error(`this WhatsApp number is not in a group called "${name}"`); sent.push({ group: name, text }); return name; },
    async sendImage(phone, image, caption) { sent.push({ phone, text: caption, image }); }, async sendDocument(phone, document, fileName, caption) { sent.push({ phone, text: caption, document, fileName }); },
    async sendStatus({ image, caption, jids }) { statuses.push({ image, caption, jids }); }, knownContacts: () => [], saved: new Set(['919800000000']), isSavedContact(ph) { return this.saved.has(ph); }, savedCount() { return this.saved.size; }, async stop() {}, inbound: m => onInbound && onInbound(m) };
}
