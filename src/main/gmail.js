// Gmail REST client. All network I/O for mail lives here; parsing is in mime.js.
'use strict';

const mime = require('./mime');

const PAGE_SIZE = 25;
const MAX_SEND_BYTES = 25 * 1024 * 1024; // Gmail's own limit for one email.

const FOLDER_QUERIES = {
  inbox: { q: 'in:inbox -category:promotions -category:social' },
  offers: { q: 'in:inbox {category:promotions category:social}' },
  sent: { labelIds: ['SENT'] },
  deleted: { labelIds: ['TRASH'], includeSpamTrash: true },
};

// A "view" is what the list is showing: a folder, a search or a person.
const viewQuery = (view) => {
  if (view.kind === 'folder' && FOLDER_QUERIES[view.id]) return FOLDER_QUERIES[view.id];
  if (view.kind === 'folder') return { labelIds: [view.id] };
  if (view.kind === 'search') return { q: view.text };
  if (view.kind === 'person') return { q: `from:${view.email}` };
  throw new Error(`Unknown view ${JSON.stringify(view)}`);
};

const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  const worker = async (start) => {
    for (let i = start; i < items.length; i += limit) results[i] = await fn(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, (_, i) => worker(i)));
  return results;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class GmailError extends Error {
  constructor(status, body) {
    super(`Gmail ${status}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

const createGmail = ({ base, getToken, refreshToken, fetchImpl = fetch }) => {
  const api = `${base}/gmail/v1/users/me`;
  const upload = `${base}/upload/gmail/v1/users/me`;

  const call = async (method, url, { query, json, body, headers = {}, raw = false } = {}, attempt = 0) => {
    const qs = query
      ? `?${Object.entries(query).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : v === undefined ? [] : [[k, v]]))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}`
      : '';
    const token = await getToken();
    const res = await fetchImpl(`${url}${qs}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: json ? JSON.stringify(json) : body,
    });
    if (res.status === 401 && attempt === 0 && refreshToken) {
      await refreshToken();
      return call(method, url, { query, json, body, headers, raw }, attempt + 1);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await sleep(500 * 2 ** attempt);
      return call(method, url, { query, json, body, headers, raw }, attempt + 1);
    }
    if (!res.ok) {
      const text = await res.text();
      let parsed = text;
      try { parsed = JSON.parse(text); } catch { /* keep text */ }
      throw new GmailError(res.status, parsed);
    }
    if (raw) return Buffer.from(await res.arrayBuffer());
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };

  const profile = () => call('GET', `${api}/profile`);

  const labels = async () => {
    const { labels: all = [] } = await call('GET', `${api}/labels`);
    return all
      .filter((l) => l.type === 'user' && l.labelListVisibility !== 'labelHide')
      .map((l) => ({ id: l.id, name: l.name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  };

  const createLabel = (name) => call('POST', `${api}/labels`, { json: { name } });
  const deleteLabel = (id) => call('DELETE', `${api}/labels/${id}`);

  const metadata = (id) => call('GET', `${api}/messages/${id}`, {
    query: { format: 'metadata', metadataHeaders: ['From', 'To', 'Subject', 'Date', 'Content-Type'] },
  });

  const listDrafts = async (pageToken) => {
    const res = await call('GET', `${api}/drafts`, { query: { maxResults: PAGE_SIZE, pageToken } });
    const drafts = res.drafts || [];
    const items = await mapLimit(drafts, 8, async (d) => ({ ...mime.summarize(await metadata(d.message.id)), draftId: d.id }));
    return { items, nextPageToken: res.nextPageToken || null };
  };

  const list = async (view, pageToken) => {
    if (view.kind === 'folder' && view.id === 'drafts') return listDrafts(pageToken);
    const { q, labelIds, includeSpamTrash } = viewQuery(view);
    const res = await call('GET', `${api}/messages`, { query: { q, labelIds, includeSpamTrash, maxResults: PAGE_SIZE, pageToken } });
    const ids = (res.messages || []).map((m) => m.id);
    const items = await mapLimit(ids, 8, async (id) => mime.summarize(await metadata(id)));
    return { items, nextPageToken: res.nextPageToken || null };
  };

  const unreadCount = async (view) => {
    const { q = '', labelIds } = viewQuery(view);
    const res = await call('GET', `${api}/messages`, { query: { q: `${q} is:unread`.trim(), labelIds, maxResults: 100 } });
    return (res.messages || []).length;
  };

  const attachment = async (messageId, attachmentId) => {
    const res = await call('GET', `${api}/messages/${messageId}/attachments/${attachmentId}`);
    return mime.b64urlToBuffer(res.data);
  };

  const attachmentBytes = (messageId, att) =>
    att.attachmentId ? attachment(messageId, att.attachmentId) : Promise.resolve(mime.b64urlToBuffer(att.data));

  // Full message, with inline (cid:) pictures turned into data: links.
  const get = async (id) => {
    const msg = mime.parseMessage(await call('GET', `${api}/messages/${id}`, { query: { format: 'full' } }));
    const inline = await mapLimit(msg.inline, 4, async (p) => ({
      cid: p.cid, url: `data:${p.mimeType};base64,${(await attachmentBytes(id, p)).toString('base64')}`,
    }));
    const html = inline.reduce(
      (acc, { cid, url }) => (acc ? acc.split(`cid:${cid}`).join(url) : acc),
      msg.html,
    );
    return { ...msg, html };
  };

  const modify = (id, add = [], remove = []) =>
    call('POST', `${api}/messages/${id}/modify`, { json: { addLabelIds: add, removeLabelIds: remove } });

  const markRead = (id) => modify(id, [], ['UNREAD']);
  const markUnread = (id) => modify(id, ['UNREAD'], []);
  // Real Gmail takes an email out of the Inbox when it is deleted, and does NOT put it back
  // when it is taken out of the Bin. So remember where it was, and put it back there ourselves.
  const KEEP_ON_RESTORE = (l) => l === 'INBOX' || l.startsWith('Label_');
  const trash = async (id) => {
    const before = await call('GET', `${api}/messages/${id}`, { query: { format: 'minimal' } });
    await call('POST', `${api}/messages/${id}/trash`);
    return { restore: (before.labelIds || []).filter(KEEP_ON_RESTORE) };
  };
  const untrash = async (id, restore) => {
    const after = await call('POST', `${api}/messages/${id}/untrash`);
    const has = (after && after.labelIds) || [];
    // Without a record (rescued from the Deleted folder), anything not in Sent, Drafts or one of
    // her folders goes back to the Inbox, so it never disappears into All Mail.
    const target = restore && restore.length ? restore
      : has.some((l) => l === 'SENT' || l === 'DRAFT' || l.startsWith('Label_')) ? [] : ['INBOX'];
    const add = target.filter((l) => !has.includes(l));
    if (add.length) await modify(id, add, []);
    return { restoredTo: target };
  };

  // Move like Outlook: the email leaves the folder it is in and lands in the target.
  const move = async (id, fromView, target) => {
    const msg = await call('GET', `${api}/messages/${id}`, { query: { format: 'minimal' } });
    const has = msg.labelIds || [];
    if (has.includes('TRASH')) await untrash(id);
    const leaving = fromView.kind === 'folder' && !FOLDER_QUERIES[fromView.id] && fromView.id !== 'drafts'
      ? [fromView.id] : [];
    const remove = [...new Set([...leaving, ...(has.includes('INBOX') && target !== 'INBOX' ? ['INBOX'] : [])])]
      .filter((l) => l !== target);
    return modify(id, [target], remove);
  };

  // Gmail's multipart upload takes up to 35 MB and keeps the thread.
  const multipartUpload = (method, url, meta, raw) => {
    const boundary = `upload_${require('crypto').randomBytes(12).toString('hex')}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      Buffer.from(raw),
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    return call(method, url, { query: { uploadType: 'multipart' }, body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` } });
  };

  const checkSize = (draft) => {
    const total = (draft.attachments || []).reduce((n, a) => n + a.data.length, 0);
    if (total > MAX_SEND_BYTES) {
      const err = new Error('TOO_BIG');
      err.code = 'TOO_BIG';
      throw err;
    }
  };

  const send = (draft) => {
    checkSize(draft);
    const raw = mime.buildRaw(draft);
    return draft.draftId
      ? multipartUpload('PUT', `${upload}/drafts/${draft.draftId}`, { message: { threadId: draft.threadId } }, raw)
        .then(() => call('POST', `${api}/drafts/send`, { json: { id: draft.draftId } }))
      : multipartUpload('POST', `${upload}/messages/send`, draft.threadId ? { threadId: draft.threadId } : {}, raw);
  };

  const saveDraft = async (draft) => {
    checkSize(draft);
    const raw = mime.buildRaw(draft);
    const meta = { message: draft.threadId ? { threadId: draft.threadId } : {} };
    const res = draft.draftId
      ? await multipartUpload('PUT', `${upload}/drafts/${draft.draftId}`, meta, raw)
      : await multipartUpload('POST', `${upload}/drafts`, meta, raw);
    return res.id;
  };

  const deleteDraft = (draftId) => call('DELETE', `${api}/drafts/${draftId}`);

  // Count addresses in the headers of recent mail. Pure counting after fetching.
  const countAddresses = async (query, headerNames, limit) => {
    const res = await call('GET', `${api}/messages`, { query: { ...query, maxResults: limit } });
    const ids = (res.messages || []).map((m) => m.id);
    const metas = await mapLimit(ids, 8, (id) => call('GET', `${api}/messages/${id}`, {
      query: { format: 'metadata', metadataHeaders: headerNames },
    }));
    const tally = metas
      .flatMap((m) => headerNames.flatMap((h) => mime.parseAddressList(mime.headerOf(m.payload.headers, h))))
      .reduce((acc, a) => {
        const prev = acc.get(a.email) || { email: a.email, name: '', count: 0 };
        return new Map(acc).set(a.email, { ...prev, name: prev.name || a.name, count: prev.count + 1 });
      }, new Map());
    return [...tally.values()].sort((a, b) => b.count - a.count);
  };

  // People she has written to (for the To box).
  const recipients = () => countAddresses({ labelIds: ['SENT'] }, ['To', 'Cc'], 300);
  // People who write to her most (suggestions for the people buttons).
  const topSenders = () => countAddresses({ q: FOLDER_QUERIES.inbox.q }, ['From'], 300);

  return {
    profile, labels, createLabel, deleteLabel, list, unreadCount, get, attachment, attachmentBytes,
    markRead, markUnread, trash, untrash, move, send, saveDraft, deleteDraft, recipients, topSenders, modify,
  };
};

module.exports = { createGmail, viewQuery, GmailError, MAX_SEND_BYTES };
