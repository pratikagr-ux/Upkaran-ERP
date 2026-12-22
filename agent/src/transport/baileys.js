// WhatsApp via a linked device (Baileys). NOTE: this is an unofficial connection — WhatsApp can ban a number that uses it.
// It is only started when MODE=live. Scan the QR code once (WhatsApp → Linked devices → Link a device); the session is
// kept in agent/auth/ so you do not have to scan again. Not covered by the automated tests (needs a real phone).
import path from 'node:path';
import { findGroup } from '../groupMatch.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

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
  let sock = null, onInbound = null, stopped = false, ready = false, groupCache = null, watchedGroups = [];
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
  // polls the agent sent (their secret key is needed to read a customer's tap) and the chat labels of your WhatsApp Business
  const stateDir = path.join(here, '../../state'), pollsFile = path.join(stateDir, 'polls.json'), labelsFile = path.join(stateDir, 'wa-labels.json');
  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const writeJson = (f, v) => { try { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v)); } catch {} };
  const polls = readJson(pollsFile, {}), waLabels = readJson(labelsFile, {});
  const hashOf = name => crypto.createHash('sha256').update(Buffer.from(name)).digest('hex');

  let baileysMod = null;
  async function connect() {
    const baileys = await import('@whiskeysockets/baileys'); baileysMod = baileys;
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    fs.mkdirSync(authDir, { recursive: true });
    const { state, saveCreds } = await baileys.useMultiFileAuthState(authDir);
    const { version } = await baileys.fetchLatestBaileysVersion();
    sock = makeWASocket({ version, auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false });
    sock.ev.on('creds.update', saveCreds);
    const learn = list => { for (const c of list || []) { const j = String(c.phoneNumber || c.id || ''); if (!j.endsWith('@s.whatsapp.net')) continue; const ph = phoneOfJid(j); contacts.add(ph); if (c.name && !saved.has(ph)) { saved.add(ph); savedDirty = true; } } flushSaved(); };
    sock.ev.on('contacts.upsert', learn); sock.ev.on('contacts.update', learn);
    sock.ev.on('messaging-history.set', ({ contacts: cs }) => learn(cs));
    sock.ev.on('labels.edit', l => { if (!l || !l.id) return; waLabels[l.id] = { name: String(l.name || ''), deleted: !!l.deleted }; writeJson(labelsFile, waLabels); });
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
    // the groups whose posts are read as orders (names as in Settings → New sales orders); a group id is looked up once per 10 minutes
    const groupNameOf = async jid => {
      if (!groupCache || Date.now() - groupCache.at > 10 * 60000 || !groupCache.list.some(g => g.id === jid)) groupCache = { at: Date.now(), list: Object.values(await sock.groupFetchAllParticipating()).map(g => ({ id: g.id, subject: String(g.subject || '') })) };
      for (const name of watchedGroups) { const { group } = findGroup(groupCache.list, name); if (group && group.id === jid) return name; }
      return null;
    };
    const ownPhone = () => (sock?.user?.id ? phoneOfJid(String(sock.user.id).split(':')[0] + '@s.whatsapp.net') : null);
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (!onInbound) return;
      for (const m of messages) {
        const fromMe = !!m.key.fromMe;
        const ts = Number(m.messageTimestamp || 0) * 1000 || Date.now();
        // 'append' = what WhatsApp held for us while the agent was off or offline. Customer messages from the last week still count
        // (a payment screenshot sent overnight); they are marked late so nothing is auto-answered hours or days afterwards.
        const late = type === 'append' && !fromMe && Date.now() - ts <= 7 * 86400000;
        const ownLate = type === 'append' && fromMe && Date.now() - ts <= 3 * 3600000;   // what you wrote in the last 3 hours while the agent was offline
        if (type !== 'notify' && !late && !ownLate) continue;                   // otherwise only new messages (not history, not this device's own sends)
        if (fromMe && sentIds.has(m.key.id)) continue;              // the agent's own send
        if (fromMe && !ownLate && Date.now() - ts > 10 * 60000) { log('your message was not read: it reached the agent ' + Math.round((Date.now() - ts) / 60000) + ' min late'); continue; }       // your own messages: only ones typed just now
        let jid = m.key.remoteJid || '';
        if (jid.endsWith('@lid') && String(m.key.remoteJidAlt || '').endsWith('@s.whatsapp.net')) jid = m.key.remoteJidAlt;   // WhatsApp's privacy IDs: use the phone-number form when it is given
        const ownLid = String(sock?.user?.lid || '').split(':')[0].split('@')[0];
        const selfChat = fromMe && (jid.endsWith('@lid') ? !!ownLid && jid.split('@')[0].split(':')[0] === ownLid : jid.endsWith('@s.whatsapp.net') && phoneOfJid(jid) === ownPhone());
        if (ownLate && !jid.endsWith('@g.us')) { log('your message in a chat reached the agent ' + Math.round((Date.now() - ts) / 60000) + ' min late and was not acted on'); continue; }   // a late "ok" could confirm the wrong thing
        if (fromMe && jid.endsWith('@g.us') && watchedGroups.length) {   // something you wrote in a group the agent watches (the dispatch group): passed on as a group order
          const gt = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
          if (gt) groupNameOf(jid).then(name => { if (name) onInbound({ phone: ownPhone(), text: gt, ts, fromMe: true, media: null, id: m.key.id || null, orderGroup: name, ...(ownLate ? { late: true } : {}) }); }).catch(e => log('group lookup failed', e.message));
          continue;
        }
        if (!selfChat && !jid.endsWith('@s.whatsapp.net')) continue;   // ignore other groups, broadcasts and chats we cannot map to a phone number
        const phone = selfChat ? ownPhone() : phoneOfJid(jid);
        const msg = m.message || {};
        if (msg.pollUpdateMessage) {                                 // a tap on one of our polls: which option (none = they took the vote back)
          const pu = msg.pollUpdateMessage, pid = pu.pollCreationMessageKey?.id, P = pid && polls[pid];
          if (fromMe || !P || !pu.vote) continue;
          const N = baileysMod.jidNormalizedUser, mine = [sock.user?.id, sock.user?.lid].filter(Boolean).map(N);
          const voters = [...new Set([m.key.remoteJid, m.key.remoteJidAlt, m.key.participant, m.key.participantAlt].filter(Boolean).map(N))];
          let vote = null;
          for (const c of mine) for (const v of voters) { if (vote) break; try { vote = baileysMod.decryptPollVote(pu.vote, { pollCreatorJid: c, pollMsgId: pid, pollEncKey: Buffer.from(P.secret, 'base64'), voterJid: v }); } catch {} }
          if (!vote) { log('a poll answer could not be read'); continue; }
          const picked = (vote.selectedOptions || []).map(b => Buffer.from(b).toString('hex'));
          const option = P.options.find(o => picked.includes(hashOf(o)));
          if (option) if (late) continue;                                // a poll tap from while we were off: the answer would arrive out of context
          onInbound({ phone, text: '', ts, fromMe: false, media: null, id: m.key.id || null, poll: { id: pid, option } });
          continue;
        }
        if (msg.orderMessage) {                                      // a cart sent from your WhatsApp catalogue
          if (fromMe) continue;
          const o = msg.orderMessage, base = { phone, text: String(o.message || '').trim(), ts, fromMe: false, media: null, id: m.key.id || null, ...(late ? { late: true } : {}) };
          const cart = { orderId: o.orderId || null, count: +o.itemCount || 0, items: [] };
          Promise.resolve(o.orderId && o.token ? sock.getOrderDetails(o.orderId, o.token) : null)
            .then(d => { cart.items = ((d && d.products) || []).map(p => ({ productId: p.id, name: p.name, qty: +p.quantity || 1 })); })
            .catch(e => log('could not read the catalogue order', e.message))
            .finally(() => onInbound({ ...base, cart }));
          continue;
        }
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
        // a photo can be downloaded later (to read the amount of a payment screenshot)
        const getMedia = kindKey === 'imageMessage' && !fromMe ? () => baileysMod.downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }) : null;
        onInbound({ phone, text, ts, fromMe, media, id: m.key.id || null, ...(late ? { late: true } : {}), ...(selfChat ? { selfChat: true } : {}), ...(statusReply ? { statusReply } : {}), ...(quoted ? { quoted } : {}), ...(getMedia ? { getMedia } : {}) });
      }
    });
  }

  const ownPhoneNow = () => (sock?.user?.id ? phoneOfJid(String(sock.user.id).split(':')[0] + '@s.whatsapp.net') : null);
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
    // A one-answer poll: the customer taps an option instead of typing. Returns the poll's message id.
    async sendPoll(phone, name, options) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const jid = jidOf(phone), secret = crypto.randomBytes(32); await sleep(1200 + Math.random() * 1800);
      const r = await sock.sendMessage(jid, { poll: { name, values: options, selectableCount: 1, messageSecret: secret } });
      remember(r); const id = r?.key?.id;
      if (id) { polls[id] = { secret: secret.toString('base64'), options, at: Date.now() };
        const old = Object.keys(polls).filter(k => Date.now() - polls[k].at > 60 * 86400000); for (const k of old) delete polls[k];
        writeJson(pollsFile, polls); }
      return id || null;
    },
    // Several photos as one album (one grouped message on their phone), each with its caption. Returns the photos' message ids.
    async sendAlbum(phone, items) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const jid = jidOf(phone); await sleep(1500 + Math.random() * 2500);
      const parent = await sock.sendMessage(jid, { album: { expectedImageCount: items.length, expectedVideoCount: 0 } }); remember(parent);
      const ids = [];
      for (const it of items) { const r = await sock.sendMessage(jid, { image: it.buf, caption: it.caption || '', albumParentKey: parent.key }); remember(r); ids.push(r?.key?.id || null); await sleep(300 + Math.random() * 500); }
      return ids;
    },
    // WhatsApp Business chat labels: make sure a label exists (by name), and put it on / take it off a chat
    knownLabels: () => ({ ...waLabels }),
    async ensureLabel(name, color = 0) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const have = Object.entries(waLabels).find(([, l]) => !l.deleted && l.name.toLowerCase() === String(name).toLowerCase());
      if (have) return have[0];
      const used = Object.keys(waLabels).map(Number).filter(Number.isFinite), id = String(Math.max(100, ...used) + 1);
      await sock.addLabel(jidOf(ownPhoneNow() || '0'), { id, name, color, deleted: false });
      waLabels[id] = { name, deleted: false }; writeJson(labelsFile, waLabels); return id;
    },
    async labelChat(phone, labelId, on = true) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const jid = jidOf(phone); on ? await sock.addChatLabel(jid, labelId) : await sock.removeChatLabel(jid, labelId);
    },
    // WhatsApp Business catalogue: list, add / change (photo, name, description; no price), remove products
    async catalogList() {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const all = []; let cursor;
      for (let i = 0; i < 20; i++) { const r = await sock.getCatalog({ limit: 50, cursor }); all.push(...(r.products || [])); cursor = r.nextPageCursor; if (!cursor || !(r.products || []).length) break; }
      return all.map(p => ({ id: p.id, retailerId: p.retailerId || '', name: p.name, hidden: !!p.isHidden, review: p.reviewStatus?.whatsapp || '' }));
    },
    async catalogSave({ productId = null, name, description, retailerId, image }) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      const base = { name, description, retailerId, images: [image], isHidden: false };
      const p = productId ? await sock.productUpdate(productId, base) : await sock.productCreate({ ...base, originCountryCode: undefined });
      return { id: p.id || productId, review: p.reviewStatus?.whatsapp || '' };
    },
    async catalogDelete(ids) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      return ids.length ? (await sock.productDelete(ids)).deleted : 0;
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
    async sendToGroup(name, text, image = null) {
      if (!sock || !ready) throw new Error('WhatsApp is not connected');
      if (!groupCache || Date.now() - groupCache.at > 10 * 60000) groupCache = { at: Date.now(), list: Object.values(await sock.groupFetchAllParticipating()).map(g => ({ id: g.id, subject: String(g.subject || '') })) };
      const { group: g, many } = findGroup(groupCache.list, name);
      if (!g) throw new Error(many ? `more than one group matches "${name}"` : `this WhatsApp number is not in a group called "${name}"`);
      await sleep(1000 + Math.random() * 2000);
      remember(await sock.sendMessage(g.id, image ? { image, caption: text } : { text }));
      return g.subject;
    },
    watchOrderGroups(names) { watchedGroups = (names || []).filter(Boolean); },
    knownContacts: () => [...contacts], isSavedContact: ph => saved.has(ph), savedCount: () => saved.size,
    async stop() { stopped = true; try { sock?.end?.(); } catch {} },
  };
}
