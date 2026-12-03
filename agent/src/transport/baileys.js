// WhatsApp via a linked device (Baileys). NOTE: this is an unofficial connection — WhatsApp can ban a number that uses it.
// It is only started when MODE=live. Scan the QR code once (WhatsApp → Linked devices → Link a device); the session is
// kept in agent/auth/ so you do not have to scan again. Not covered by the automated tests (needs a real phone).
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { phoneOfJid, jidOf } from '../phone.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function createBaileysTransport({ authDir = path.join(here, '../../auth'), onStatus = () => {}, log = console.log } = {}) {
  let sock = null, onInbound = null, stopped = false, ready = false;
  const contacts = new Set();                       // numbers WhatsApp has told us about (for the experimental "everyone" audience)
  const logger = pino({ level: 'silent' });

  async function connect() {
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);
    const { version } = await baileys.fetchLatestBaileysVersion();
    sock = makeWASocket({ version, auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false });
    sock.ev.on('creds.update', saveCreds);
    const learn = list => { for (const c of list || []) { const j = String(c.id || ''); if (j.endsWith('@s.whatsapp.net')) contacts.add(phoneOfJid(j)); } };
    sock.ev.on('contacts.upsert', learn); sock.ev.on('contacts.update', learn);
    sock.ev.on('messaging-history.set', ({ contacts: cs }) => learn(cs));
    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) { log('Scan this QR code with WhatsApp → Linked devices → Link a device:'); qrcode.generate(qr, { small: true }); }
      if (connection === 'open') { ready = true; onStatus('open'); log('WhatsApp connected'); }
      if (connection === 'close') {
        ready = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === baileys.DisconnectReason.loggedOut) { onStatus('logged-out'); log('WhatsApp logged this device out — delete the auth folder and scan again'); }
        else if (!stopped) { onStatus('reconnecting'); setTimeout(() => connect().catch(e => log('reconnect failed', e.message)), 5000); }
      }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' || !onInbound) return;
      for (const m of messages) {
        if (m.key.fromMe) continue;
        const jid = m.key.remoteJid || '';
        if (!jid.endsWith('@s.whatsapp.net')) continue;            // ignore groups, broadcasts and privacy-ID ("@lid") chats
        const text = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
        if (!text) continue;
        onInbound({ phone: phoneOfJid(jid), text, ts: Number(m.messageTimestamp || 0) * 1000 || Date.now() });
      }
    });
  }

  return {
    async start(cb) { onInbound = cb; await connect(); },
    async send(phone, text) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const jid = jidOf(phone);
      await sock.sendPresenceUpdate('composing', jid);
      await sleep(2500 + Math.random() * 5000 + Math.min(text.length * 25, 6000));     // typing time, like a person
      await sock.sendMessage(jid, { text });
      await sock.sendPresenceUpdate('paused', jid);
    },
    // Post a Status (photo + caption) visible only to `jids` (plus yourself). Unofficial feature of the linked-device connection.
    async sendStatus({ image, caption, jids }) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const baileys = await import('@whiskeysockets/baileys');
      const own = sock.user && sock.user.id ? baileys.jidNormalizedUser(sock.user.id) : null;
      const list = [...new Set([...jids, own].filter(Boolean))];
      await sock.sendMessage('status@broadcast', { image, caption }, { statusJidList: list });
    },
    knownContacts: () => [...contacts],
    async stop() { stopped = true; try { sock?.end?.(); } catch {} },
  };
}
