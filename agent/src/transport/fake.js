// Stand-in for WhatsApp, used by the tests: records what would be sent.
export function createFakeTransport() {
  const sent = []; let onInbound = null;
  return { sent, async start(cb) { onInbound = cb; }, async send(phone, text) { sent.push({ phone, text }); }, async stop() {}, inbound: m => onInbound && onInbound(m) };
}
