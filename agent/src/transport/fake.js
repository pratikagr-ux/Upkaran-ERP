// Stand-in for WhatsApp, used by the tests: records what would be sent.
export function createFakeTransport() {
  const sent = [], statuses = []; let onInbound = null;
  return { sent, statuses, async start(cb) { onInbound = cb; }, async send(phone, text) { sent.push({ phone, text }); },
    async sendStatus({ image, caption, jids }) { statuses.push({ image, caption, jids }); }, knownContacts: () => [], async stop() {}, inbound: m => onInbound && onInbound(m) };
}
