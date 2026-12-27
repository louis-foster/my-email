// A small fake of Google sign-in and the parts of the Gmail API that My Email uses.
// Used by the end-to-end test so every feature can be exercised without a real mailbox.
'use strict';

const http = require('http');

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

// --- Minimal MIME parsing for messages the app sends ---
const splitHeadBody = (text) => {
  const i = text.search(/\r?\n\r?\n/);
  return i < 0 ? [text, ''] : [text.slice(0, i), text.slice(i).replace(/^\r?\n\r?\n/, '')];
};
const parseHeaders = (head) => head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).filter(Boolean)
  .map((l) => { const k = l.indexOf(':'); return { name: l.slice(0, k).trim(), value: l.slice(k + 1).trim() }; });
const hv = (headers, name) => (headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value || '';
const decodeWords = (s) => s.replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_, b) => Buffer.from(b, 'base64').toString('utf8'));

const parseMime = (text) => {
  const [head, body] = splitHeadBody(text);
  const headers = parseHeaders(head);
  const ct = hv(headers, 'Content-Type') || 'text/plain';
  const mimeType = ct.split(';')[0].trim().toLowerCase();
  const boundary = (/boundary="?([^";]+)"?/i.exec(ct) || [])[1];
  if (mimeType.startsWith('multipart/') && boundary) {
    const parts = body.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith('--')).map((p) => parseMime(p.replace(/^\r?\n/, '')));
    return { headers, mimeType, parts };
  }
  const enc = hv(headers, 'Content-Transfer-Encoding').toLowerCase();
  const data = enc === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : Buffer.from(body, 'utf8');
  const disp = hv(headers, 'Content-Disposition');
  const fnStar = /filename\*=UTF-8''([^;]+)/i.exec(disp);
  const fn = /filename="?([^";]+)"?/i.exec(disp);
  const filename = fnStar ? decodeURIComponent(fnStar[1]) : fn ? fn[1] : '';
  return { headers, mimeType, filename, data };
};

// --- Building stored messages ---
let seq = 1000;
const nextId = () => (seq++).toString(16);

const leaf = (mimeType, content, extra = {}) => ({
  mimeType, headers: [{ name: 'Content-Type', value: `${mimeType}${/^text/.test(mimeType) ? '; charset="UTF-8"' : ''}` }, ...(extra.headers || [])],
  filename: extra.filename || '', data: Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
});

const makeMessage = ({ from, to = 'Mum <mum@example.com>', subject, text, html, labels, daysAgo = 0, hoursAgo = 0, attachments = [], inline = [], threadId, extraHeaders = [] }) => {
  const id = nextId();
  const body = html
    ? { mimeType: 'multipart/alternative', headers: [{ name: 'Content-Type', value: 'multipart/alternative' }], parts: [leaf('text/plain', text || ''), leaf('text/html', html)] }
    : leaf('text/plain', text || '');
  const related = inline.length
    ? { mimeType: 'multipart/related', headers: [{ name: 'Content-Type', value: 'multipart/related' }], parts: [body, ...inline.map((i) => leaf(i.mimeType, i.data, { headers: [{ name: 'Content-ID', value: `<${i.cid}>` }, { name: 'Content-Disposition', value: 'inline' }], filename: i.filename || '' }))] }
    : body;
  const top = attachments.length
    ? { mimeType: 'multipart/mixed', headers: [{ name: 'Content-Type', value: 'multipart/mixed; boundary=x' }], parts: [related, ...attachments.map((a) => leaf(a.mimeType, a.data, { filename: a.filename, headers: [{ name: 'Content-Disposition', value: `attachment; filename="${a.filename}"` }] }))] }
    : related;
  const date = Date.now() - daysAgo * 86400000 - hoursAgo * 3600000;
  top.headers = [
    { name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: subject },
    { name: 'Date', value: new Date(date).toUTCString() }, { name: 'Message-ID', value: `<${id}@mock.example>` },
    ...extraHeaders, ...top.headers,
  ];
  return { id, threadId: threadId || id, labelIds: labels, internalDate: date, payload: top };
};

const fromRaw = (raw, labels, threadId) => {
  const parsed = parseMime(raw);
  const id = nextId();
  parsed.headers = [...parsed.headers, { name: 'From', value: 'Mum <mum@example.com>' }, { name: 'Message-ID', value: `<${id}@mock.example>` }]
    .map((h) => ({ ...h, value: decodeWords(h.value) }));
  return { id, threadId: threadId || id, labelIds: labels, internalDate: Date.now(), payload: parsed, raw };
};

// --- Turning stored messages into Gmail API answers ---
const textOf = (part) => (part.parts ? part.parts.map(textOf).join(' ') : /^text\//.test(part.mimeType) ? part.data.toString('utf8') : '');

const toApiPart = (part, msgId, path = '0') => {
  if (part.parts) {
    return { partId: path, mimeType: part.mimeType, filename: '', headers: part.headers, body: { size: 0 }, parts: part.parts.map((p, i) => toApiPart(p, msgId, `${path}.${i}`)) };
  }
  const isAttachment = Boolean(part.filename) || /^image\//.test(part.mimeType);
  return {
    partId: path, mimeType: part.mimeType, filename: part.filename || '', headers: part.headers,
    body: isAttachment ? { size: part.data.length, attachmentId: `att-${msgId}-${path}` } : { size: part.data.length, data: b64url(part.data) },
  };
};

const findPart = (part, path, target) => {
  if (path === target) return part;
  return (part.parts || []).map((p, i) => findPart(p, `${path}.${i}`, target)).find(Boolean) || null;
};

const snippetOf = (m) => textOf(m.payload).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
  .replace(/&/g, '&amp;').replace(/'/g, '&#39;');

const apiMessage = (m, format, metadataHeaders) => {
  const base = { id: m.id, threadId: m.threadId, labelIds: m.labelIds, snippet: snippetOf(m), internalDate: String(m.internalDate), sizeEstimate: 1000 };
  if (format === 'minimal') return base;
  if (format === 'metadata') {
    const wanted = (metadataHeaders || []).map((h) => h.toLowerCase());
    return { ...base, payload: { mimeType: m.payload.mimeType, headers: m.payload.headers.filter((h) => wanted.includes(h.name.toLowerCase())) } };
  }
  return { ...base, payload: toApiPart(m.payload, m.id) };
};

// --- Search ---
const tokenize = (q) => (q.match(/-?\{[^}]*\}|-?"[^"]*"|\S+/g) || []);
const matchToken = (m, token) => {
  const neg = token.startsWith('-');
  const t = neg ? token.slice(1) : token;
  const res = (() => {
    if (t.startsWith('{')) return tokenize(t.slice(1, -1)).some((x) => matchToken(m, x));
    const [k, v] = t.includes(':') ? [t.slice(0, t.indexOf(':')).toLowerCase(), t.slice(t.indexOf(':') + 1).toLowerCase()] : [null, t.toLowerCase().replace(/"/g, '')];
    if (k === 'in') return m.labelIds.includes({ inbox: 'INBOX', sent: 'SENT', trash: 'TRASH', drafts: 'DRAFT' }[v] || v.toUpperCase());
    if (k === 'category') return m.labelIds.includes(`CATEGORY_${{ primary: 'PERSONAL' }[v] || v.toUpperCase()}`);
    if (k === 'is') return v === 'unread' ? m.labelIds.includes('UNREAD') : false;
    if (k === 'from') return hv(m.payload.headers, 'From').toLowerCase().includes(v);
    if (k === 'label') return m.labelIds.includes(v);
    const hay = `${hv(m.payload.headers, 'Subject')} ${hv(m.payload.headers, 'From')} ${textOf(m.payload)}`.toLowerCase();
    return hay.includes(v);
  })();
  return neg ? !res : res;
};

const createMock = () => {
  const state = { messages: [], labels: [], drafts: [], log: [], accessToken: null, refreshToken: 'mock-refresh', revoked: false, ttl: 3600, codes: new Map() };
  const sysLabels = ['INBOX', 'SENT', 'TRASH', 'DRAFT', 'UNREAD', 'SPAM', 'STARRED', 'IMPORTANT', 'CATEGORY_PERSONAL', 'CATEGORY_SOCIAL', 'CATEGORY_PROMOTIONS', 'CATEGORY_UPDATES', 'CATEGORY_FORUMS'];

  const byId = (id) => state.messages.find((m) => m.id === id);

  const readBody = (req) => new Promise((resolve) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); });
  const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };

  // multipart/related upload: JSON metadata + message/rfc822
  const parseUpload = (req, body) => {
    const boundary = (/boundary=([^;]+)/.exec(req.headers['content-type']) || [])[1];
    const text = body.toString('utf8');
    const parts = text.split(`--${boundary}`).slice(1, -1).map((p) => splitHeadBody(p.replace(/^\r?\n/, ''))[1].replace(/\r\n$/, ''));
    return { meta: JSON.parse(parts[0] || '{}'), raw: parts[1] || '' };
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const body = await readBody(req);
    state.log.push({ method: req.method, path: p, query: url.search });

    // Sign-in
    if (p === '/authorize') {
      const code = `code-${Date.now()}`;
      state.codes.set(code, url.searchParams.get('code_challenge'));
      res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri')}?code=${code}&state=${url.searchParams.get('state')}` });
      return res.end();
    }
    if (p === '/token') {
      const form = new URLSearchParams(body.toString());
      if (form.get('grant_type') === 'authorization_code') {
        if (!state.codes.has(form.get('code')) || !form.get('code_verifier') || !form.get('client_secret')) return send(res, 400, { error: 'invalid_grant' });
        state.revoked = false;
        state.accessToken = `mock-access-${Date.now()}`;
        return send(res, 200, { access_token: state.accessToken, refresh_token: state.refreshToken, expires_in: state.ttl, token_type: 'Bearer', scope: state.scope || 'https://www.googleapis.com/auth/gmail.modify' });
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (state.revoked || form.get('refresh_token') !== state.refreshToken) return send(res, 400, { error: 'invalid_grant' });
        state.accessToken = `mock-access-${Date.now()}`;
        state.log.push({ refreshed: true });
        return send(res, 200, { access_token: state.accessToken, expires_in: state.ttl, token_type: 'Bearer' });
      }
      return send(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/__scope') { state.scope = url.searchParams.get('s') || null; return send(res, 200, {}); }
    if (p === '/__revoke') { state.revoked = true; state.accessToken = 'revoked'; return send(res, 200, {}); }
    if (p === '/__expire') { state.accessToken = `mock-access-${Date.now()}-new`; return send(res, 200, {}); }

    if ((req.headers.authorization || '') !== `Bearer ${state.accessToken}`) return send(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });

    const api = p.replace(/^\/(upload\/)?gmail\/v1\/users\/me/, '');
    const isUpload = p.startsWith('/upload/');
    let m;

    if (api === '/profile') return send(res, 200, { emailAddress: 'mum@example.com', messagesTotal: state.messages.length });
    if (api === '/labels' && req.method === 'GET') {
      return send(res, 200, { labels: [...sysLabels.map((id) => ({ id, name: id, type: 'system' })), ...state.labels.map((l) => ({ ...l, type: 'user', labelListVisibility: 'labelShow' }))] });
    }
    if (api === '/labels' && req.method === 'POST') {
      const l = { id: `Label_${nextId()}`, name: JSON.parse(body).name };
      state.labels.push(l);
      return send(res, 200, l);
    }
    if ((m = /^\/messages\/([^/]+)\/attachments\/(.+)$/.exec(api))) {
      const msg = byId(m[1]);
      const path = m[2].replace(`att-${m[1]}-`, '');
      const part = msg && findPart(msg.payload, '0', path);
      return part ? send(res, 200, { size: part.data.length, data: b64url(part.data) }) : send(res, 404, {});
    }
    if (api === '/messages' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const labelIds = url.searchParams.getAll('labelIds');
      const spamTrash = url.searchParams.get('includeSpamTrash') === 'true' || labelIds.includes('TRASH');
      const max = Number(url.searchParams.get('maxResults') || 100);
      const start = Number(url.searchParams.get('pageToken') || 0);
      const hits = state.messages
        .filter((x) => spamTrash || !x.labelIds.includes('TRASH'))
        .filter((x) => labelIds.every((l) => x.labelIds.includes(l)))
        .filter((x) => tokenize(q).every((t) => matchToken(x, t)))
        .sort((a, b) => b.internalDate - a.internalDate);
      const page = hits.slice(start, start + max);
      return send(res, 200, { messages: page.map((x) => ({ id: x.id, threadId: x.threadId })), resultSizeEstimate: hits.length, ...(start + max < hits.length ? { nextPageToken: String(start + max) } : {}) });
    }
    if ((m = /^\/messages\/([^/]+)$/.exec(api)) && req.method === 'GET') {
      const msg = byId(m[1]);
      return msg ? send(res, 200, apiMessage(msg, url.searchParams.get('format'), url.searchParams.getAll('metadataHeaders'))) : send(res, 404, {});
    }
    if ((m = /^\/messages\/([^/]+)\/modify$/.exec(api))) {
      const msg = byId(m[1]);
      const { addLabelIds = [], removeLabelIds = [] } = JSON.parse(body);
      msg.labelIds = [...new Set([...msg.labelIds.filter((l) => !removeLabelIds.includes(l)), ...addLabelIds])];
      return send(res, 200, apiMessage(msg, 'minimal'));
    }
    if ((m = /^\/messages\/([^/]+)\/trash$/.exec(api))) {
      const msg = byId(m[1]);
      msg.labelIds = [...msg.labelIds.filter((l) => l !== 'INBOX'), 'TRASH'];
      msg.trashedFrom = msg.trashedFrom || [];
      return send(res, 200, apiMessage(msg, 'minimal'));
    }
    if ((m = /^\/messages\/([^/]+)\/untrash$/.exec(api))) {
      const msg = byId(m[1]);
      // Like real Gmail: only the TRASH label goes; the email does not return to the Inbox by itself.
      msg.labelIds = msg.labelIds.filter((l) => l !== 'TRASH');
      return send(res, 200, apiMessage(msg, 'minimal'));
    }
    if (api === '/messages/send' && isUpload) {
      const { meta, raw } = parseUpload(req, body);
      const msg = fromRaw(raw, ['SENT'], meta.threadId);
      state.messages.push(msg);
      state.log.push({ sent: msg.id, threadId: meta.threadId || null });
      return send(res, 200, { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds });
    }
    if (api === '/drafts' && req.method === 'GET') {
      return send(res, 200, { drafts: state.drafts.map((d) => ({ id: d.id, message: { id: d.messageId, threadId: byId(d.messageId).threadId } })) });
    }
    if (api === '/drafts' && isUpload && req.method === 'POST') {
      const { meta, raw } = parseUpload(req, body);
      const msg = fromRaw(raw, ['DRAFT'], meta.message && meta.message.threadId);
      state.messages.push(msg);
      const d = { id: `r-${nextId()}`, messageId: msg.id };
      state.drafts.push(d);
      return send(res, 200, { id: d.id, message: { id: msg.id } });
    }
    if ((m = /^\/drafts\/([^/]+)$/.exec(api)) && isUpload && req.method === 'PUT') {
      const d = state.drafts.find((x) => x.id === m[1]);
      const { meta, raw } = parseUpload(req, body);
      state.messages = state.messages.filter((x) => x.id !== d.messageId);
      const msg = fromRaw(raw, ['DRAFT'], meta.message && meta.message.threadId);
      state.messages.push(msg);
      d.messageId = msg.id;
      return send(res, 200, { id: d.id, message: { id: msg.id } });
    }
    if (api === '/drafts/send') {
      const { id } = JSON.parse(body);
      const d = state.drafts.find((x) => x.id === id);
      const msg = byId(d.messageId);
      msg.labelIds = ['SENT'];
      state.drafts = state.drafts.filter((x) => x.id !== id);
      state.log.push({ sent: msg.id, fromDraft: id });
      return send(res, 200, { id: msg.id, threadId: msg.threadId, labelIds: msg.labelIds });
    }
    if ((m = /^\/drafts\/([^/]+)$/.exec(api)) && req.method === 'DELETE') {
      const d = state.drafts.find((x) => x.id === m[1]);
      state.drafts = state.drafts.filter((x) => x.id !== m[1]);
      state.messages = state.messages.filter((x) => x.id !== d.messageId);
      res.writeHead(204); return res.end();
    }
    return send(res, 404, { error: `mock has no ${req.method} ${p}` });
  };

  const server = http.createServer((req, res) => handler(req, res).catch((e) => send(res, 500, { error: String(e) })));
  return { server, state, parseMime, hv, makeMessage };
};

// --- The seeded mailbox ---
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDK+mmyAAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');

const seed = (mock) => {
  const L = (name) => { const l = { id: `Label_${name.replace(/\W/g, '')}`, name }; mock.state.labels.push(l); return l.id; };
  const family = L('Family');
  const bills = L('Bills');
  const grandkids = L('Family/Grandkids');
  L('Deleted Items');
  const add = (o) => { const m = mock.makeMessage(o); mock.state.messages.push(m); return m; };
  add({ from: 'Sue Matthews <sue@example.com>', subject: 'Photos from the weekend', text: 'Here are the photos from Sunday lunch. Love, Sue', labels: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'], hoursAgo: 1,
    attachments: [{ filename: 'garden.png', mimeType: 'image/png', data: PNG }, { filename: 'menu.pdf', mimeType: 'application/pdf', data: PDF }, { filename: 'free-game.exe', mimeType: 'application/octet-stream', data: Buffer.from('MZ') }] });
  add({ from: 'Louis <louis@example.com>', subject: 'Christmas plans', text: 'Hi Mum, what time do you want us on the 25th?', labels: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'], hoursAgo: 3 });
  add({ from: 'City Dental <bookings@citydental.example>', subject: 'Your appointment reminder', labels: ['INBOX', 'UNREAD', 'CATEGORY_UPDATES'], daysAgo: 1,
    html: '<p>Your <b>dentist</b> appointment is on Tuesday 13 January at 10:30 am.</p><p><img src="https://tracker.example/pixel.gif" alt=""></p><p><a href="https://citydental.example/manage">Change my booking</a></p>',
    text: 'Your dentist appointment is on Tuesday 13 January at 10:30 am.' });
  add({ from: 'Tom <tom@example.com>', subject: 'Re: Lawnmower', text: 'No worries, I can bring it round on Saturday.', labels: ['INBOX', 'CATEGORY_PERSONAL'], daysAgo: 3 });
  add({ from: 'Garden club <club@garden.example>', subject: 'Photo of the month', labels: ['INBOX', 'CATEGORY_PERSONAL'], daysAgo: 4,
    html: '<p>This month\'s winner:</p><img src="cid:rose1"><p>Well done!</p>', text: 'This month\'s winner', inline: [{ cid: 'rose1', mimeType: 'image/png', data: PNG }] });
  add({ from: 'Big Sale Shop <deals@shop.example>', subject: '50% off everything', text: 'Huge sale this weekend only.', labels: ['INBOX', 'CATEGORY_PROMOTIONS'], daysAgo: 2 });
  add({ from: 'Facebook <notify@facebook.example>', subject: 'You have 3 new friend requests', text: 'See who wants to connect.', labels: ['INBOX', 'CATEGORY_SOCIAL'], daysAgo: 2 });
  add({ from: 'Westpac <statements@westpac.example>', subject: 'Your statement is ready', text: 'Your December statement is available.', labels: [bills, 'CATEGORY_UPDATES'], daysAgo: 10 });
  add({ from: 'Sue Matthews <sue@example.com>', subject: 'Grandkids at the beach', text: 'Lovely day at the beach.', labels: [grandkids, 'CATEGORY_PERSONAL'], daysAgo: 20 });
  add({ from: 'Margaret <margaret@example.com>', subject: 'Lift to the dentist?', text: 'Happy to drive you to the dentist on Tuesday.', labels: [family, 'CATEGORY_PERSONAL'], daysAgo: 30 });
  add({ from: 'Old News <news@old.example>', subject: 'Old newsletter', text: 'Already deleted.', labels: ['TRASH', 'CATEGORY_PROMOTIONS'], daysAgo: 5 });
  add({ from: 'Mum <mum@example.com>', to: 'Sue Matthews <sue@example.com>', subject: 'Lunch on Sunday', text: 'See you then.', labels: ['SENT'], daysAgo: 6 });
  add({ from: 'Mum <mum@example.com>', to: 'Susan Brown <susanb@example.com>, Tom <tom@example.com>', subject: 'Book club', text: 'Thursday?', labels: ['SENT'], daysAgo: 8 });
  // Enough older inbox mail to need "Show more emails".
  Array.from({ length: 30 }, (_, i) => add({ from: `Neighbour ${i} <n${i}@example.com>`, subject: `Street newsletter ${i}`, text: 'Street news.', labels: ['INBOX', 'CATEGORY_PERSONAL'], daysAgo: 40 + i }));
  const draftMsg = add({ from: 'Mum <mum@example.com>', to: 'Tom <tom@example.com>', subject: 'Half-written note', text: 'Dear Tom, I wanted to say', labels: ['DRAFT'], daysAgo: 0, hoursAgo: 5 });
  mock.state.drafts.push({ id: 'r-draft1', messageId: draftMsg.id });
  return { family, bills, grandkids };
};

module.exports = { createMock, seed, PNG, PDF, parseMime };

if (require.main === module) {
  const mock = createMock();
  seed(mock);
  mock.server.listen(Number(process.env.PORT || 4555), () => console.log(`mock gmail on ${mock.server.address().port}`));
}
