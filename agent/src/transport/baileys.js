// WhatsApp via a linked device (Baileys). NOTE: this is an unofficial connection — WhatsApp can ban a number that uses it.
// It is only started when MODE=live. Scan the QR code once (WhatsApp → Linked devices → Link a device); the session is
// kept in agent/auth/ so you do not have to scan again. Not covered by the automated tests (needs a real phone).
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { createRequire } from 'node:module';

// A scannable QR page (state/qr/index.html, refreshes itself) — easier than the text QR in a terminal. Shows nothing but the code.
const req = createRequire(import.meta.url);
const QRCodeLib = req('qrcode-terminal/vendor/QRCode'), QRLevel = req('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');
const qrDir = new URL('../../state/qr/', import.meta.url);
function writeQrPage(qr, note) {
  try {
    fs.mkdirSync(qrDir, { recursive: true });
    let body;
    if (qr) {
      const q = new QRCodeLib(-1, QRLevel.L); q.addData(qr); q.make();
      const n = q.getModuleCount(), cell = 8, pad = 4, size = (n + pad * 2) * cell;
      let rects = ''; for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) rects += `<rect x="${(c + pad) * cell}" y="${(r + pad) * cell}" width="${cell}" height="${cell}"/>`;
      body = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="360" height="360" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${rects}</g></svg><p>On your phone: WhatsApp → Settings → <b>Linked devices</b> → <b>Link a device</b>, then scan this code.<br><small>It refreshes itself every few seconds.</small></p>`;
    } else body = `<h2>${note}</h2>`;
    fs.writeFileSync(new URL('index.html', qrDir), `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><title>Link WhatsApp</title><body style="font-family:-apple-system,sans-serif;text-align:center;padding:24px;background:#f4f6fb">${body}</body>`);
  } catch {}
}
import { phoneOfJid, jidOf } from '../phone.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function createBaileysTransport({ authDir = path.join(here, '../../auth'), onStatus = () => {}, log = console.log } = {}) {
  let sock = null, onInbound = null, stopped = false, ready = false, groupCache = null;
  const sentIds = new Set();                        // messages the agent itself sent (so they are not mistaken for ones you typed)
  const remember = r => { const id = r?.key?.id; if (id) { sentIds.add(id); if (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value); } };
  const MEDIA = { imageMessage: 'photo', documentMessage: 'document', documentWithCaptionMessage: 'document', audioMessage: 'voice note', videoMessage: 'video', stickerMessage: null };
  const contacts = new Set();                       // numbers WhatsApp has told us about (for the experimental "everyone" audience)
  // numbers saved in your phone's address book (WhatsApp gives their saved name): the agent never answers these as "new numbers".
  // Kept on disk because WhatsApp sends the address book mainly when the device is first linked.
  const savedFile = path.join(authDir, 'saved-contacts.json');
  let saved = new Set(); try { saved = new Set(JSON.parse(fs.readFileSync(savedFile, 'utf8'))); } catch {}
  let savedDirty = false;
  const flushSaved = () => { if (!savedDirty) return; savedDirty = false; try { fs.writeFileSync(savedFile, JSON.stringify([...saved])); } catch {} };
  const logger = pino({ level: 'silent' });

  async function connect() {
    const baileys = await import('@whiskeysockets/baileys');
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);
    const { version } = await baileys.fetchLatestBaileysVersion();
    sock = makeWASocket({ version, auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false });
    sock.ev.on('creds.update', saveCreds);
    const learn = list => { for (const c of list || []) { const j = String(c.phoneNumber || c.id || ''); if (!j.endsWith('@s.whatsapp.net')) continue; const ph = phoneOfJid(j); contacts.add(ph); if (c.name && !saved.has(ph)) { saved.add(ph); savedDirty = true; } } flushSaved(); };
    sock.ev.on('contacts.upsert', learn); sock.ev.on('contacts.update', learn);
    sock.ev.on('messaging-history.set', ({ contacts: cs }) => learn(cs));
    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) { log('Scan this QR code with WhatsApp → Linked devices → Link a device:'); qrcode.generate(qr, { small: true }); writeQrPage(qr); }
      if (connection === 'open') { ready = true; onStatus('open'); log('WhatsApp connected'); writeQrPage(null, '✓ WhatsApp is linked. You can close this page.'); }
      if (connection === 'close') {
        ready = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === baileys.DisconnectReason.loggedOut) { onStatus('logged-out'); log('WhatsApp logged this device out — delete the auth folder and scan again'); }
        else if (!stopped) { onStatus('reconnecting'); setTimeout(() => connect().catch(e => log('reconnect failed', e.message)), 5000); }
      }
    });
    const ownPhone = () => (sock?.user?.id ? phoneOfJid(String(sock.user.id).split(':')[0] + '@s.whatsapp.net') : null);
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (!onInbound) return;
      for (const m of messages) {
        const fromMe = !!m.key.fromMe;
        if (type !== 'notify') continue;                            // only new messages (not history, not this device's own sends)
        if (fromMe && sentIds.has(m.key.id)) continue;              // the agent's own send
        const ts = Number(m.messageTimestamp || 0) * 1000 || Date.now();
        if (fromMe && Date.now() - ts > 10 * 60000) continue;       // your own messages: only ones typed just now
        let jid = m.key.remoteJid || '';
        if (jid.endsWith('@lid') && String(m.key.remoteJidAlt || '').endsWith('@s.whatsapp.net')) jid = m.key.remoteJidAlt;   // WhatsApp's privacy IDs: use the phone-number form when it is given
        const ownLid = String(sock?.user?.lid || '').split(':')[0].split('@')[0];
        const selfChat = fromMe && (jid.endsWith('@lid') ? !!ownLid && jid.split('@')[0].split(':')[0] === ownLid : jid.endsWith('@s.whatsapp.net') && phoneOfJid(jid) === ownPhone());
        if (!selfChat && !jid.endsWith('@s.whatsapp.net')) continue;   // ignore groups, broadcasts and chats we cannot map to a phone number
        const phone = selfChat ? ownPhone() : phoneOfJid(jid);
        const msg = m.message || {};
        const kindKey = Object.keys(MEDIA).find(k => msg[k]);
        const media = kindKey ? MEDIA[kindKey] : null;
        if (kindKey && !media) continue;                             // stickers
        const text = msg.conversation || msg.extendedTextMessage?.text || msg.imageMessage?.caption || msg.documentMessage?.caption || msg.documentWithCaptionMessage?.message?.documentMessage?.caption || msg.videoMessage?.caption || '';
        if (!text && !media) continue;
        // a reply that quotes something: your Status (which product they mean) or an earlier message (a photo we sent)
        const inner = msg.extendedTextMessage || msg.imageMessage || msg.videoMessage || msg.documentMessage || msg.audioMessage || {};
        const ci = inner.contextInfo || null, q = ci && ci.quotedMessage;
        const qText = q ? q.conversation || q.extendedTextMessage?.text || q.imageMessage?.caption || q.videoMessage?.caption || '' : '';
        const statusReply = ci && ci.remoteJid === 'status@broadcast' ? { id: ci.stanzaId || null, caption: String(qText).slice(0, 1000) } : null;
        const quoted = !statusReply && q ? { id: ci.stanzaId || null, text: String(qText).slice(0, 1000) } : null;
        onInbound({ phone, text, ts, fromMe, media, id: m.key.id || null, ...(selfChat ? { selfChat: true } : {}), ...(statusReply ? { statusReply } : {}), ...(quoted ? { quoted } : {}) });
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
      remember(await sock.sendMessage(jid, { text }));
      await sock.sendPresenceUpdate('paused', jid);
    },
    async sendImage(phone, image, caption = '') {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const jid = jidOf(phone); await sleep(1500 + Math.random() * 2500);
      remember(await sock.sendMessage(jid, { image, caption }));
    },
    async sendDocument(phone, document, fileName, caption = '') {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const jid = jidOf(phone); await sleep(1500 + Math.random() * 2500);
      remember(await sock.sendMessage(jid, { document, mimetype: 'application/pdf', fileName, caption }));
    },
    // Post a Status (photo + caption) visible only to `jids` (plus yourself). Unofficial feature of the linked-device connection.
    async sendStatus({ image, caption, jids }) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const baileys = await import('@whiskeysockets/baileys');
      const own = sock.user && sock.user.id ? baileys.jidNormalizedUser(sock.user.id) : null;
      const list = [...new Set([...jids, own].filter(Boolean))];
      const r = await sock.sendMessage('status@broadcast', { image, caption }, { statusJidList: list });
      remember(r);
      return r?.key?.id || null;                                   // replies to this Status quote this id
    },
    // a WhatsApp group the linked number is in, by its name (exact, else the only one containing it)
    async sendToGroup(name, text) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      if (!groupCache || Date.now() - groupCache.at > 10 * 60000) groupCache = { at: Date.now(), list: Object.values(await sock.groupFetchAllParticipating()).map(g => ({ id: g.id, subject: String(g.subject || '') })) };
      const n = String(name).trim().toLowerCase(), exact = groupCache.list.filter(g => g.subject.trim().toLowerCase() === n), part = groupCache.list.filter(g => g.subject.toLowerCase().includes(n));
      const g = exact[0] || (part.length === 1 ? part[0] : null);
      if (!g) throw new Error(part.length > 1 ? `more than one group matches "${name}"` : `this WhatsApp number is not in a group called "${name}"`);
      await sleep(1000 + Math.random() * 2000);
      remember(await sock.sendMessage(g.id, { text }));
      return g.subject;
    },
    knownContacts: () => [...contacts], isSavedContact: ph => saved.has(ph), savedCount: () => saved.size,
    async stop() { stopped = true; try { sock?.end?.(); } catch {} },
  };
}
