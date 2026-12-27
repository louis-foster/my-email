// Electron main process: the window, Google sign-in, and the bridge between the screen and Gmail.
'use strict';

const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, Menu, net } = require('electron');

// All requests to Google go through Electron's own (Chrome's) networking, which uses Windows'
// certificates and proxy settings. Node's built-in fetch failed on a real Windows laptop.
const webFetch = (url, opts) => net.fetch(url, opts);

// Error text for the log, including the underlying reason Node or Chrome gave.
const describe = (err) => [err && err.message, err && err.cause && (err.cause.code || err.cause.message)].filter(Boolean).join(' | ');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createGmail } = require('./gmail');
const auth = require('./auth');
const mime = require('./mime');
const { createStore, loadOAuthConfig } = require('./store');
const { setupUpdates } = require('./updater');

const env = process.env;
if (env.MYEMAIL_USERDATA) app.setPath('userData', env.MYEMAIL_USERDATA);

const GOOGLE = {
  api: env.MYEMAIL_GMAIL_BASE || 'https://gmail.googleapis.com',
  authUrl: env.MYEMAIL_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: env.MYEMAIL_TOKEN_URL || 'https://oauth2.googleapis.com/token',
};

// Test mode writes what would have happened (open a file, print, open a link) to a log instead.
const testLog = (entry) => {
  if (!env.MYEMAIL_TEST_LOG) return false;
  fs.appendFileSync(env.MYEMAIL_TEST_LOG, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  return true;
};

// Files that are safe to open on her computer. Anything else (programs, scripts, shortcuts,
// macro documents, zips) is refused.
const SAFE_TO_OPEN = new Set([
  'pdf', 'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'tif', 'tiff', 'txt', 'rtf', 'csv',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'mp3', 'm4a', 'wav', 'mp4', 'mov', 'ics',
]);
const PRINTABLE_IN_APP = /^image\/(jpeg|png|gif|bmp|webp)$/i;
const extOf = (name) => (/\.([a-z0-9]+)$/i.exec(name || '') || [])[1]?.toLowerCase() || '';
const safeName = (name) => (name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120);

let win = null;
let store = null;
let gmail = null;
let tokens = null;
let oauth = null;
let account = null;

const userDir = () => app.getPath('userData');
const tempDir = () => {
  const dir = path.join(os.tmpdir(), 'my-email-files');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const errorCode = (err) => {
  if (['SIGNED_OUT', 'TOO_BIG', 'NOT_SAFE', 'NO_GMAIL_PERMISSION', 'SIGN_IN_CANCELLED', 'SIGN_IN_FAILED'].includes(err.code)) return err.code;
  if (err.status === 401 || err.status === 403) return 'SIGNED_OUT';
  if (err instanceof TypeError || /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|net::ERR_(INTERNET_DISCONNECTED|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|TIMED_OUT|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|PROXY_CONNECTION_FAILED|NETWORK_IO_SUSPENDED)/i.test(String(err.message) + String(err.cause))) return 'OFFLINE';
  return 'FAILED';
};

// A small log in her app folder (%APPDATA%\\My Email\\my-email.log) so Louis can see what went wrong.
// It holds error messages only: no email content and no sign-in tokens.
const appLog = (entry) => {
  try {
    const file = path.join(userDir(), 'my-email.log');
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(-300).join('\n') : '';
    fs.writeFileSync(file, `${old}${new Date().toISOString()} v${app.getVersion()} ${entry}\n`);
  } catch { /* logging must never break the app */ }
};

const getToken = async () => {
  if (env.MYEMAIL_STATIC_TOKEN) return env.MYEMAIL_STATIC_TOKEN;
  if (!tokens) { const e = new Error('SIGNED_OUT'); e.code = 'SIGNED_OUT'; throw e; }
  if (tokens.access_token && tokens.expires_at - 60000 > Date.now()) return tokens.access_token;
  return forceRefresh();
};

const forceRefresh = async () => {
  if (env.MYEMAIL_STATIC_TOKEN) return env.MYEMAIL_STATIC_TOKEN;
  try {
    const fresh = await auth.refresh({ ...oauth, tokenUrl: GOOGLE.tokenUrl, refreshToken: tokens.refresh_token, fetchImpl: webFetch });
    tokens = { ...tokens, ...fresh };
    store.saveTokens(tokens);
    return tokens.access_token;
  } catch (err) {
    if (err.code === 'SIGNED_OUT') { tokens = null; store.clearTokens(); }
    throw err;
  }
};

const openExternal = (url) => {
  if (testLog({ action: 'openExternal', url })) {
    // In tests the fake Google sign-in page redirects straight back, so just follow it.
    if (env.MYEMAIL_FOLLOW_SIGNIN) fetch(url).catch(() => {});
    return;
  }
  shell.openExternal(url);
};

const isWebLink = (url) => /^https?:\/\//i.test(url);

// --- Printing --------------------------------------------------------------

const escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const printHtml = async (html, label) => {
  const file = path.join(tempDir(), `print-${Date.now()}.html`);
  fs.writeFileSync(file, html);
  const printer = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
  await printer.loadFile(file);
  if (env.MYEMAIL_TEST_LOG) {
    const pdf = await printer.webContents.printToPDF({});
    const out = path.join(path.dirname(env.MYEMAIL_TEST_LOG), `printed-${Date.now()}.pdf`);
    fs.writeFileSync(out, pdf);
    testLog({ action: 'print', label, pdf: out, bytes: pdf.length });
    printer.destroy();
    return true;
  }
  return new Promise((resolve) => {
    printer.webContents.print({ silent: false, printBackground: true }, (ok) => { printer.destroy(); resolve(ok); });
  });
};

const messagePrintPage = (msg, showImages) => `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${showImages ? 'https:' : ''}; style-src 'unsafe-inline'">
<style>body{font-family:Segoe UI,Arial,sans-serif;font-size:14pt;margin:24px}h1{font-size:20pt;margin:0 0 8px}
.meta{color:#444;border-bottom:1px solid #999;padding-bottom:10px;margin-bottom:16px}pre{white-space:pre-wrap;font-family:inherit}</style>
</head><body><h1>${escapeHtml(msg.subject)}</h1>
<div class="meta">From: ${escapeHtml(msg.from.name ? `${msg.from.name} <${msg.from.email}>` : msg.from.email)}<br>
To: ${escapeHtml(msg.to.map((t) => t.email).join(', '))}<br>Date: ${escapeHtml(new Date(msg.date).toLocaleString('en-NZ', { dateStyle: 'full', timeStyle: 'short' }))}</div>
${msg.html != null ? msg.html : `<pre>${escapeHtml(msg.text || '')}</pre>`}</body></html>`;

// --- Attachments ---------------------------------------------------------------

const saveAttachment = async (messageId, att) => {
  const data = await gmail.attachmentBytes(messageId, att);
  const dir = fs.mkdtempSync(path.join(tempDir(), 'a-'));
  const file = path.join(dir, safeName(att.filename));
  fs.writeFileSync(file, data);
  if (process.platform === 'win32') {
    // Mark it as from the internet so Office opens it in Protected View.
    try { fs.writeFileSync(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n'); } catch { /* not NTFS */ }
  }
  return { file, data };
};

const assertSafe = (filename) => {
  if (!SAFE_TO_OPEN.has(extOf(filename))) { const e = new Error('NOT_SAFE'); e.code = 'NOT_SAFE'; throw e; }
};

// --- Handlers the screen can call ---------------------------------------------------

const handlers = {
  state: async () => ({
    signedIn: Boolean(tokens) || Boolean(env.MYEMAIL_STATIC_TOKEN),
    configured: Boolean(oauth) || Boolean(env.MYEMAIL_STATIC_TOKEN),
    account,
    version: app.getVersion(),
    settings: (({ people, hiddenFolders }) => ({ people, hiddenFolders }))(store.loadSettings()),
  }),

  signIn: async () => {
    if (!oauth) throw Object.assign(new Error('NOT_CONFIGURED'), { code: 'NOT_CONFIGURED' });
    const got = await auth.signIn({ ...oauth, authUrl: GOOGLE.authUrl, tokenUrl: GOOGLE.tokenUrl, openExternal, fetchImpl: webFetch });
    tokens = got;
    try {
      account = (await gmail.profile()).emailAddress;
    } catch (err) {
      tokens = null;
      const code = errorCode(err);
      throw Object.assign(new Error(`after sign-in, reading Gmail failed: ${String(err.message).slice(0, 300)}`),
        { code: code === 'OFFLINE' ? 'OFFLINE' : err.status === 403 ? 'NO_GMAIL_PERMISSION' : 'SIGN_IN_FAILED' });
    }
    store.saveTokens(tokens);
    if (win) win.focus();
    return account;
  },

  profile: async () => {
    account = (await gmail.profile()).emailAddress;
    return account;
  },

  folders: () => gmail.labels(),
  list: (view, pageToken) => gmail.list(view, pageToken),
  unread: (view) => gmail.unreadCount(view),
  get: (id) => gmail.get(id),
  markRead: (id) => gmail.markRead(id),
  markUnread: (id) => gmail.markUnread(id),
  // Remember where each deleted email was (kept on her computer), so "Put it back" works
  // the same straight away or from the Deleted folder weeks later.
  trash: async (id) => {
    const res = await gmail.trash(id);
    const { trashed = {} } = store.loadSettings();
    const recent = Object.entries({ ...trashed, [id]: res.restore }).slice(-500);
    store.saveSettings({ trashed: Object.fromEntries(recent) });
    return res;
  },
  untrash: async (id, restore) => {
    const { trashed = {} } = store.loadSettings();
    const res = await gmail.untrash(id, restore || trashed[id]);
    store.saveSettings({ trashed: Object.fromEntries(Object.entries(trashed).filter(([k]) => k !== id)) });
    return res;
  },
  move: (id, fromView, target) => gmail.move(id, fromView, target),
  deleteDraft: (draftId) => gmail.deleteDraft(draftId),

  // Draft coming from the screen carries attachment references; turn them into bytes here.
  send: async (draft) => gmail.send(await withAttachmentBytes(draft)),
  saveDraft: async (draft) => gmail.saveDraft(await withAttachmentBytes(draft)),

  pickFiles: async () => {
    const picked = env.MYEMAIL_TEST_PICK_FILE
      ? { canceled: false, filePaths: fs.readFileSync(env.MYEMAIL_TEST_PICK_FILE, 'utf8').split('\n').filter(Boolean) }
      : await dialog.showOpenDialog(win, { title: 'Choose a photo or file', properties: ['openFile', 'multiSelections'] });
    if (picked.canceled) return [];
    return picked.filePaths.map((p) => ({ kind: 'file', path: p, filename: path.basename(p), size: fs.statSync(p).size }));
  },

  openAttachment: async (messageId, att) => {
    assertSafe(att.filename);
    const { file } = await saveAttachment(messageId, att);
    if (testLog({ action: 'openPath', file, filename: att.filename })) return true;
    const err = await shell.openPath(file);
    if (err) throw new Error(err);
    return true;
  },

  printAttachment: async (messageId, att) => {
    assertSafe(att.filename);
    if (!PRINTABLE_IN_APP.test(att.mimeType || '')) {
      // PDFs and documents print best from their own program, so open them there.
      const { file } = await saveAttachment(messageId, att);
      if (testLog({ action: 'openPath', file, filename: att.filename, forPrint: true })) return 'opened';
      const err = await shell.openPath(file);
      if (err) throw new Error(err);
      return 'opened';
    }
    const data = await gmail.attachmentBytes(messageId, att);
    const page = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>@page{margin:12mm}body{margin:0;text-align:center}
img{max-width:100%;max-height:96vh}</style></head><body><img src="data:${att.mimeType};base64,${data.toString('base64')}"></body></html>`;
    await printHtml(page, att.filename);
    return 'printed';
  },

  printMessage: async (id, showImages) => printHtml(messagePrintPage(await gmail.get(id), showImages), 'message'),

  openLink: async (url) => {
    if (!isWebLink(url)) return false;
    openExternal(url);
    return true;
  },

  replyDraft: async (id, mode) => {
    const msg = await gmail.get(id);
    const forward = mode === 'forward';
    const atts = forward ? msg.attachments.map((a) => ({ kind: 'gmail', messageId: id, ...a })) : [];
    return {
      to: forward ? [] : mime.replyRecipients(msg),
      subject: forward ? mime.forwardSubject(msg.subject) : mime.replySubject(msg.subject),
      text: forward ? mime.quoteForForward(msg) : mime.quoteForReply(msg),
      threadId: forward ? null : msg.threadId,
      inReplyTo: forward ? null : msg.messageId,
      references: forward ? null : msg.references,
      attachments: atts,
    };
  },

  recipients: async () => {
    const s = store.loadSettings();
    if (Date.now() - s.recipientsUpdatedAt < 6 * 3600 * 1000 && s.recipientsCache.length) return s.recipientsCache;
    const list = await gmail.recipients();
    store.saveSettings({ recipientsCache: list.slice(0, 500), recipientsUpdatedAt: Date.now() });
    return list;
  },

  topSenders: () => gmail.topSenders(),
  saveSettings: async (patch) => (({ people, hiddenFolders }) => ({ people, hiddenFolders }))(
    store.saveSettings({ people: patch.people.slice(0, 8), hiddenFolders: patch.hiddenFolders || [] })),

  installUpdate: async () => updates.install(),
  checkUpdate: async () => updates.check(),
};

const withAttachmentBytes = async (draft) => ({
  ...draft,
  attachments: await Promise.all((draft.attachments || []).map(async (a) => ({
    filename: a.filename,
    mimeType: a.mimeType || mimeFromName(a.filename),
    data: a.kind === 'file' ? fs.readFileSync(a.path) : await gmail.attachmentBytes(a.messageId, a),
  }))),
});

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', pdf: 'application/pdf', txt: 'text/plain',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  heic: 'image/heic', webp: 'image/webp', mp4: 'video/mp4', mov: 'video/quicktime',
};
const mimeFromName = (name) => MIME_BY_EXT[extOf(name)] || 'application/octet-stream';

const registerHandlers = () =>
  Object.entries(handlers).forEach(([name, fn]) =>
    ipcMain.handle(name, async (_e, ...args) => {
      try { return { ok: true, value: await fn(...args) }; } catch (err) {
        const code = errorCode(err);
        if (env.MYEMAIL_TEST_LOG) testLog({ action: 'error', handler: name, code, message: String(err.message).slice(0, 500) });
        else console.error(name, err);
        if (code !== 'OFFLINE') appLog(`${name} ${code}: ${describe(err).slice(0, 500)}`);
        return { ok: false, code };
      }
    }));

let updates = { install: async () => false, check: async () => false };

const createWindow = () => {
  win = new BrowserWindow({
    width: 1500, height: 940, minWidth: 1100, minHeight: 700, show: false,
    title: 'My Email', backgroundColor: '#f5f6f8',
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebLink(url)) openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (isWebLink(url)) openExternal(url); } });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
};

// Self-test for Louis's helper: "My Email.exe" --self-test checks this copy can reach Google's
// sign-in and Gmail servers from inside the app, writes the answer to my-email.log, and closes.
const selfTest = async () => {
  const tryOne = async (label, url, opts) => {
    try { const r = await webFetch(url, opts); appLog(`self-test ${label}: reached, HTTP ${r.status}`); return true; } catch (err) { appLog(`self-test ${label}: FAILED ${describe(err)}`); return false; }
  };
  const a = await tryOne('Google sign-in server', GOOGLE.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code&code=self-test' });
  const b = await tryOne('Gmail server', `${GOOGLE.api}/gmail/v1/users/me/profile`, {});
  appLog(`self-test ${a && b ? 'PASSED' : 'FAILED'} (sign-in details present: ${Boolean(oauth)})`);
  app.exit(0);
};

app.whenReady().then(() => {
  store = createStore({ dir: userDir(), safeStorage, allowPlaintext: env.MYEMAIL_ALLOW_PLAINTEXT === '1' });
  oauth = loadOAuthConfig([
    path.join(process.resourcesPath || '', 'oauth.json'),
    path.join(__dirname, '..', '..', 'oauth.json'),
    path.join(userDir(), 'oauth.json'),
  ]);
  if (process.argv.includes('--self-test')) { selfTest(); return; }
  tokens = store.loadTokens();
  gmail = createGmail({ base: GOOGLE.api, getToken, refreshToken: forceRefresh, fetchImpl: webFetch });
  registerHandlers();
  createWindow();
  updates = setupUpdates({ app, send: (ch, v) => win && win.webContents.send(ch, v), log: testLog });
});

app.on('window-all-closed', () => app.quit());
