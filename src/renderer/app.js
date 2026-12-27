// The screen. One state object; render() draws it. Gmail work happens in the main process via window.mail.
'use strict';

// ---------- Small pure helpers ----------

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = ['#0f6cbd', '#8e44ad', '#c0392b', '#16a085', '#2c3e50', '#27ae60', '#d35400', '#7f8c8d', '#b0306a', '#00838f'];
const colorFor = (email = '') => COLORS[[...email].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const initials = (name, email) => {
  const words = (name || email || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase().slice(0, 2);
};
const avatar = (name, email, cls = '') => `<span class="av ${cls}" style="background:${colorFor(email)}">${esc(initials(name, email))}</span>`;
const displayName = (a) => (a ? a.name || a.email : '');
const isEmail = (s) => /^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/.test(s.trim());

const DAY = 24 * 3600 * 1000;
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const groupOf = (t, now = Date.now()) => {
  const today = startOfDay(now);
  if (t >= today) return 'Today';
  if (t >= today - DAY) return 'Yesterday';
  if (t >= today - 6 * DAY) return 'Earlier this week';
  return 'Older';
};
const shortWhen = (t, now = Date.now()) => {
  const d = new Date(t);
  if (t >= startOfDay(now)) return d.toLocaleTimeString('en-NZ', { hour: 'numeric', minute: '2-digit' });
  if (t >= startOfDay(now) - 6 * DAY) return d.toLocaleDateString('en-NZ', { weekday: 'short' });
  return d.toLocaleDateString('en-NZ', { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
};
const longWhen = (t) => new Date(t).toLocaleString('en-NZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const sizeText = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fileKind = (att) => (/^image\//.test(att.mimeType || '') ? 'Photo' : /pdf/.test(att.mimeType || '') ? 'PDF document' : 'File');
const hasRemoteImages = (html) => /<img[^>]+src\s*=\s*["']?\s*https?:/i.test(html || '') || /url\(\s*["']?https?:/i.test(html || '');
const linkify = (html) => html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
const MAX_BYTES = 25 * 1024 * 1024;
// Same list as the main process, which checks again before opening anything.
const SAFE_EXT = new Set(['pdf', 'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'heic', 'tif', 'tiff', 'txt', 'rtf', 'csv',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'mp3', 'm4a', 'wav', 'mp4', 'mov', 'ics']);
const isSafeFile = (name) => SAFE_EXT.has(((/\.([a-z0-9]+)$/i.exec(name || '') || [])[1] || '').toLowerCase());

const BUILT_IN = [
  { id: 'inbox', name: 'Inbox', ic: '📥' },
  { id: 'offers', name: 'Offers and newsletters', ic: '📰' },
  { id: 'sent', name: 'Sent', ic: '📤' },
  { id: 'drafts', name: 'Drafts', ic: '📝' },
];
const DELETED = { id: 'deleted', name: 'Deleted', ic: '🗑️' };
const INBOX_VIEW = { kind: 'folder', id: 'inbox' };
const sameView = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- State ----------

let state = {
  phase: 'starting', // starting | setup | signin | waiting | ready | settings
  account: '', version: '', people: [], hiddenFolders: [],
  folders: [], unread: 0,
  view: INBOX_VIEW, items: [], nextPageToken: null, loading: false,
  selectedId: null, message: null, showImages: false,
  compose: null, recipients: [], suggestions: [], sugIndex: 0,
  offline: false, updateReady: null, toast: null, dialog: null,
  searchText: '', settingsDraft: null, topSenders: [],
};
const set = (patch) => { state = { ...state, ...patch }; render(); };

// ---------- Talking to the main process ----------

const call = async (name, ...args) => {
  const res = await window.mail[name](...args);
  if (res.ok) {
    if (state.offline) set({ offline: false });
    return res.value;
  }
  const err = new Error(res.code);
  err.code = res.code;
  throw err;
};

const SIGNIN_ERRORS = {
  NO_GMAIL_PERMISSION: 'Google did not let My Email see your email. Click "Sign in with Google" again. On the last Google page, tick the box about reading and sending your Gmail, then click Continue.',
  SIGN_IN_CANCELLED: 'Sign-in was stopped on the Google page. Click "Sign in with Google" to try again.',
  OFFLINE: 'Your computer is not connected to the internet. Check the internet is on, then click "Sign in with Google" again.',
  SIGN_IN_FAILED: 'Sign-in did not finish. Click "Sign in with Google" to try again. If it happens again, ask Louis to help.',
};

const failed = (err) => {
  if (err.code === 'OFFLINE') return set({ offline: true });
  if (err.code === 'SIGNED_OUT') return set({ phase: 'signin', compose: null, dialog: null, toast: null });
  if (err.code === 'NOT_SAFE') {
    return set({ dialog: { kind: 'info', title: 'This file can\u2019t be opened here', text: 'To keep your computer safe, My Email only opens photos and documents. Ask Louis if you need this file.' } });
  }
  if (err.code === 'TOO_BIG') return setCompose({ hint: 'These files are too big to send together. Remove one and try again.', hintErr: true });
  console.error(err);
  return showToast('Something went wrong. Please try again.');
};

let toastTimer = null;
const showToast = (text, undo = null) => {
  clearTimeout(toastTimer);
  set({ toast: { text, undo } });
  toastTimer = setTimeout(() => set({ toast: null }), undo ? 12000 : 5000);
};

// ---------- Loading ----------

let listRequest = 0;
const loadView = async (view, { keepSelection = false } = {}) => {
  const req = ++listRequest;
  set({
    view, loading: true, ...(keepSelection ? {} : { items: [], selectedId: null, message: null }),
    searchText: view.kind === 'search' ? view.text : state.searchText,
  });
  try {
    const { items, nextPageToken } = await call('list', view);
    if (req !== listRequest) return;
    set({ items, nextPageToken, loading: false });
  } catch (err) {
    if (req === listRequest) set({ loading: false });
    failed(err);
  }
};

const loadMore = async () => {
  if (!state.nextPageToken) return;
  const req = listRequest;
  try {
    const { items, nextPageToken } = await call('list', state.view, state.nextPageToken);
    if (req !== listRequest) return;
    set({ items: [...state.items, ...items], nextPageToken });
  } catch (err) { failed(err); }
};

const refreshUnread = async () => {
  try { set({ unread: await call('unread', INBOX_VIEW) }); } catch (err) { if (err.code !== 'OFFLINE') failed(err); }
};

const refreshFolders = async () => {
  try { set({ folders: await call('folders') }); } catch (err) { failed(err); }
};

const start = async () => {
  try {
    const s = await call('state');
    set({ version: s.version, people: s.settings.people || [], hiddenFolders: s.settings.hiddenFolders || [] });
    if (!s.configured) return set({ phase: 'setup' });
    if (!s.signedIn) return set({ phase: 'signin' });
    const account = await call('profile');
    set({ phase: 'ready', account });
    await Promise.all([refreshFolders(), loadView(INBOX_VIEW), refreshUnread()]);
  } catch (err) { failed(err); }
};

// Every minute, pick up new mail if she is looking at the top of a folder and not writing.
setInterval(() => {
  if (state.phase !== 'ready' || state.compose || state.loading) return;
  refreshUnread();
  const list = document.getElementById('list');
  if (state.view.kind === 'folder' && (!list || list.scrollTop < 40)) loadView(state.view, { keepSelection: true });
}, 60000);

// ---------- Opening an email ----------

const openMessage = async (id) => {
  if (state.view.kind === 'folder' && state.view.id === 'drafts') return openDraft(id);
  set({ selectedId: id, message: null, compose: null, showImages: false });
  try {
    const message = await call('get', id);
    if (state.selectedId !== id) return;
    const known = state.people.some((p) => p.email === message.from.email);
    set({ message, showImages: known });
    const item = state.items.find((m) => m.id === id);
    if (item && item.unread) {
      set({ items: state.items.map((m) => (m.id === id ? { ...m, unread: false } : m)) });
      await call('markRead', id);
      refreshUnread();
    }
  } catch (err) { failed(err); }
};

// ---------- Writing ----------

let composeKey = 0;
const openCompose = (draft) => {
  composeKey += 1;
  set({
    compose: {
      key: composeKey, to: [], subject: '', text: '', attachments: [], threadId: null, inReplyTo: null,
      references: null, draftId: null, hint: '', hintErr: false, toInput: '', dirty: false, ...draft,
    },
    suggestions: [],
  });
  loadRecipients();
  // Put the cursor where she starts typing: the To box, or the top of the message for a reply.
  // Only the reply's message box gets its cursor moved, and only once, before any typing.
  const target = draft && draft.to && draft.to.length ? document.getElementById('c-text') : document.getElementById('c-to');
  if (target) {
    target.focus();
    if (target.tagName === 'TEXTAREA') { target.setSelectionRange(0, 0); target.scrollTop = 0; }
  }
};

const setCompose = (patch) => set({ compose: state.compose ? { ...state.compose, ...patch } : null });

const loadRecipients = async () => {
  if (state.recipients.length) return;
  try {
    state = { ...state, recipients: await call('recipients') };
    // She may have started typing while the list was loading: show suggestions for what is there now.
    if (state.compose && state.compose.toInput) { state = { ...state, suggestions: suggestFor(state.compose.toInput), sugIndex: 0 }; renderComposeParts(); }
  } catch (err) { if (err.code !== 'OFFLINE') console.error(err); }
};

const suggestFor = (text) => {
  const t = text.trim().toLowerCase();
  if (!t) return [];
  const chosen = new Set(state.compose.to.map((a) => a.email));
  const matches = (r) => r.email.startsWith(t) || (r.name || '').toLowerCase().split(/\s+/).some((w) => w.startsWith(t)) || (r.name || '').toLowerCase().startsWith(t);
  return state.recipients.filter((r) => !chosen.has(r.email) && matches(r)).slice(0, 6);
};

const addRecipient = (person) => {
  const c = state.compose;
  if (c.to.some((a) => a.email === person.email)) return;
  setCompose({ to: [...c.to, { name: person.name || '', email: person.email }], toInput: '', hint: '', hintErr: false, dirty: true });
  state = { ...state, suggestions: [], sugIndex: 0 };
  const input = document.getElementById('c-to');
  if (input) { input.value = ''; input.focus(); }
  renderComposeParts();
};

const draftFromCompose = () => {
  const c = state.compose;
  const typed = c.toInput.trim();
  const to = typed && isEmail(typed) && !c.to.some((a) => a.email === typed.toLowerCase())
    ? [...c.to, { name: '', email: typed.toLowerCase() }] : c.to;
  return {
    to, subject: c.subject, text: c.text, threadId: c.threadId, inReplyTo: c.inReplyTo,
    references: c.references, draftId: c.draftId, attachments: c.attachments,
  };
};

const tooBig = (atts) => atts.reduce((n, a) => n + (a.size || 0), 0) > MAX_BYTES;

const sendCompose = async () => {
  const draft = draftFromCompose();
  if (!draft.to.length) {
    const typed = state.compose.toInput.trim();
    return setCompose({ hint: typed ? `"${typed}" isn\u2019t a full email address. Pick a name from the list, or type the whole address.` : 'Who is this email to? Type their name in the To box.', hintErr: true });
  }
  if (tooBig(draft.attachments)) return setCompose({ hint: 'These files are too big to send together. Remove one and try again.', hintErr: true });
  setCompose({ hint: 'Sending...', hintErr: false });
  try {
    await call('send', draft);
    set({ compose: null, recipients: [] });
    showToast('Email sent.');
    if (state.view.kind === 'folder' && ['sent', 'drafts'].includes(state.view.id)) loadView(state.view);
  } catch (err) { setCompose({ hint: '', hintErr: false }); failed(err); }
};

const saveCompose = async () => {
  setCompose({ hint: 'Saving...', hintErr: false });
  try {
    await call('saveDraft', draftFromCompose());
    set({ compose: null });
    showToast('Saved in Drafts. You can finish it later.');
    if (state.view.kind === 'folder' && state.view.id === 'drafts') loadView(state.view);
  } catch (err) { setCompose({ hint: '', hintErr: false }); failed(err); }
};

const openDraft = async (id) => {
  const item = state.items.find((m) => m.id === id);
  set({ selectedId: id, message: null });
  try {
    const msg = await call('get', id);
    openCompose({
      draftId: item && item.draftId, to: msg.to, subject: msg.subject, text: msg.text || '', threadId: msg.threadId,
      attachments: msg.attachments.map((a) => ({ kind: 'gmail', messageId: id, ...a })),
    });
  } catch (err) { failed(err); }
};

// ---------- Actions (clicks) ----------

const currentId = () => (state.message && !state.compose ? state.message.id : null);
const inDeleted = () => state.view.kind === 'folder' && state.view.id === 'deleted';
const inDrafts = () => state.view.kind === 'folder' && state.view.id === 'drafts';
const removeFromList = (id) => set({ items: state.items.filter((m) => m.id !== id), selectedId: null, message: null });

const folderName = (id) => {
  const f = [...BUILT_IN, DELETED].find((b) => b.id === id) || state.folders.find((l) => l.id === id);
  return f ? f.name.split('/').pop() : '';
};

const actions = {
  folder: ({ id }) => { set({ settingsDraft: null }); loadView({ kind: 'folder', id }); },
  person: ({ email }) => {
    const p = state.people.find((x) => x.email === email);
    loadView({ kind: 'person', email, name: p ? p.name : email });
  },
  search: () => {
    const text = (document.getElementById('q') || {}).value || '';
    if (text.trim()) loadView({ kind: 'search', text: text.trim() });
  },
  clearSearch: () => { set({ searchText: '' }); loadView(INBOX_VIEW); },
  open: ({ id }) => openMessage(id),
  more: () => loadMore(),
  new: () => openCompose({}),
  reply: async () => {
    try { openCompose({ ...(await call('replyDraft', currentId(), 'reply')) }); } catch (err) { failed(err); }
  },
  forward: async () => {
    try { openCompose({ ...(await call('replyDraft', currentId(), 'forward')) }); } catch (err) { failed(err); }
  },
  moveDialog: () => set({ dialog: { kind: 'move' } }),
  moveTo: async ({ target }) => {
    const id = currentId();
    const fromView = state.view;
    set({ dialog: null });
    try {
      await call('move', id, fromView, target);
      removeFromList(id);
      const back = fromView.kind === 'folder' && !['sent', 'deleted', 'drafts'].includes(fromView.id)
        ? (fromView.id === 'inbox' || fromView.id === 'offers' ? 'INBOX' : fromView.id) : null;
      showToast(`Moved to ${target === 'INBOX' ? 'Inbox' : folderName(target)}.`, back ? { type: 'move', id, from: { kind: 'folder', id: target }, target: back } : null);
      refreshUnread();
    } catch (err) { failed(err); }
  },
  markUnread: async () => {
    const id = currentId();
    try {
      await call('markUnread', id);
      set({ items: state.items.map((m) => (m.id === id ? { ...m, unread: true } : m)), selectedId: null, message: null });
      showToast('Marked as unread. It will stay bold until you open it again.');
      refreshUnread();
    } catch (err) { failed(err); }
  },
  print: async () => {
    try { await call('printMessage', currentId(), state.showImages); } catch (err) { failed(err); }
  },
  delete: () => set({ dialog: { kind: inDrafts() ? 'deleteDraft' : 'delete' } }),
  throwDraft: () => set({ dialog: { kind: 'deleteDraft' } }),
  confirmDelete: async () => {
    const id = currentId() || state.selectedId;
    set({ dialog: null });
    try {
      if ((state.compose && state.compose.draftId) || inDrafts()) {
        const item = state.items.find((m) => m.id === id);
        await call('deleteDraft', (state.compose && state.compose.draftId) || item.draftId);
        set({ compose: null });
        removeFromList(id);
        return showToast('Draft thrown away.');
      }
      const { restore } = await call('trash', id);
      removeFromList(id);
      showToast('Email moved to Deleted.', { type: 'untrash', id, restore });
      refreshUnread();
    } catch (err) { failed(err); }
  },
  putBack: async () => {
    const id = currentId();
    try {
      await call('untrash', id);
      removeFromList(id);
      showToast('Put back where it was.');
      refreshUnread();
    } catch (err) { failed(err); }
  },
  undo: async () => {
    const undo = state.toast && state.toast.undo;
    set({ toast: null });
    if (!undo) return;
    try {
      if (undo.type === 'untrash') await call('untrash', undo.id, undo.restore);
      if (undo.type === 'move') await call('move', undo.id, undo.from, undo.target);
      showToast('Put back.');
      loadView(state.view, { keepSelection: true });
      refreshUnread();
    } catch (err) { failed(err); }
  },
  openAtt: async ({ i }) => {
    try { await call('openAttachment', state.message.id, state.message.attachments[Number(i)]); } catch (err) { failed(err); }
  },
  printAtt: async ({ i }) => {
    try {
      const how = await call('printAttachment', state.message.id, state.message.attachments[Number(i)]);
      if (how === 'opened') showToast('The file is open. Use Print in that window.');
    } catch (err) { failed(err); }
  },
  showPics: () => set({ showImages: true }),
  pickSug: ({ i }) => addRecipient(state.suggestions[Number(i)]),
  removeTo: ({ i }) => setCompose({ to: state.compose.to.filter((_, k) => k !== Number(i)), dirty: true }),
  addFiles: async () => {
    try {
      const files = await call('pickFiles');
      const attachments = [...state.compose.attachments, ...files];
      setCompose({ attachments, dirty: true, ...(tooBig(attachments) ? { hint: 'These files are too big to send together. Remove one.', hintErr: true } : { hint: '', hintErr: false }) });
    } catch (err) { failed(err); }
  },
  removeAtt: ({ i }) => {
    const attachments = state.compose.attachments.filter((_, k) => k !== Number(i));
    setCompose({ attachments, dirty: true, ...(tooBig(attachments) ? {} : { hint: '', hintErr: false }) });
  },
  send: () => sendCompose(),
  saveLater: () => saveCompose(),
  cancel: () => (state.compose && state.compose.dirty ? set({ dialog: { kind: 'discard' } }) : set({ compose: null })),
  discard: () => set({ compose: null, dialog: null }),
  closeDialog: () => set({ dialog: null }),
  install: async () => { try { await call('installUpdate'); } catch (err) { failed(err); } },
  later: () => set({ updateReady: null }),
  retry: () => { set({ offline: false }); start(); },
  signIn: async () => {
    set({ phase: 'waiting', signinError: null });
    try {
      const account = await call('signIn');
      set({ phase: 'ready', account });
      await Promise.all([refreshFolders(), loadView(INBOX_VIEW), refreshUnread()]);
    } catch (err) {
      set({ phase: 'signin', signinError: SIGNIN_ERRORS[err.code] || SIGNIN_ERRORS.SIGN_IN_FAILED });
    }
  },
  closeSettings: () => set({ phase: 'ready', settingsDraft: null }),
  addPerson: ({ email }) => {
    const s = state.topSenders.find((p) => p.email === email);
    const d = state.settingsDraft;
    if (d.people.length >= 8 || d.people.some((p) => p.email === email)) return;
    set({ settingsDraft: { ...d, people: [...d.people, { email, name: (s && s.name) || email.split('@')[0] }] } });
  },
  removePerson: ({ i }) => set({ settingsDraft: { ...state.settingsDraft, people: state.settingsDraft.people.filter((_, k) => k !== Number(i)) } }),
  toggleFolder: ({ id }) => {
    const d = state.settingsDraft;
    const hidden = d.hiddenFolders.includes(id) ? d.hiddenFolders.filter((x) => x !== id) : [...d.hiddenFolders, id];
    set({ settingsDraft: { ...d, hiddenFolders: hidden } });
  },
  saveSettings: async () => {
    const names = [...document.querySelectorAll('[data-person-name]')].map((el) => el.value.trim());
    const people = state.settingsDraft.people.map((p, k) => ({ ...p, name: names[k] || p.name }));
    try {
      const saved = await call('saveSettings', { people, hiddenFolders: state.settingsDraft.hiddenFolders });
      set({ people: saved.people, hiddenFolders: saved.hiddenFolders, settingsDraft: { ...state.settingsDraft, people: saved.people } });
      showToast('Settings saved.');
    } catch (err) { failed(err); }
  },
  checkUpdate: async () => {
    try { showToast((await call('checkUpdate')) ? 'Checked for updates.' : 'Could not check for updates (only works in the installed app).'); } catch (err) { failed(err); }
  },
  signInAgain: () => set({ phase: 'signin' }),
};

const openSettings = async () => {
  if (state.phase !== 'ready') return;
  set({ phase: 'settings', settingsDraft: { people: state.people, hiddenFolders: state.hiddenFolders }, topSenders: [] });
  try { set({ topSenders: await call('topSenders') }); } catch (err) { failed(err); }
};

// ---------- Drawing ----------

const setHtml = (el, html) => { if (el && el._html !== html) { el.innerHTML = html; el._html = html; return true; } return false; };

const topbarHtml = () => {
  const canAct = Boolean(currentId());
  const dis = canAct ? '' : 'disabled';
  const del = inDeleted()
    ? `<button class="tb right" data-act="putBack" ${dis}><span class="ic">↶</span>Put it back</button>`
    : `<button class="tb right" data-act="delete" ${dis}><span class="ic">🗑️</span>Delete</button>`;
  return `<div class="appname">✉️ My Email</div>
    <button class="tb primary" data-act="new"><span class="ic">✏️</span>New email</button>
    <button class="tb" data-act="reply" ${dis}><span class="ic">↩️</span>Reply</button>
    <button class="tb" data-act="forward" ${dis}><span class="ic">➡️</span>Forward</button>
    <button class="tb" data-act="moveDialog" ${dis}><span class="ic">📁</span>Move to folder</button>
    <button class="tb" data-act="markUnread" ${dis}><span class="ic">🔵</span>Mark unread</button>
    <button class="tb" data-act="print" ${dis}><span class="ic">🖨️</span>Print</button>
    ${del}`;
};

const barsHtml = () => [
  state.updateReady ? `<div class="update">⬆️ <span><b>A new version of My Email is ready.</b> It takes about a minute. Your emails are not affected.</span>
    <button class="btn fill" data-act="install">Install now</button><button class="btn" data-act="later">Later</button></div>` : '',
  state.offline ? `<div class="offline">📡 <span><b>You are not connected to the internet.</b> Your emails will come back when you are.</span>
    <button class="btn" data-act="retry">Try again</button></div>` : '',
].join('');

const findHtml = () => {
  const on = state.view.kind === 'person' ? state.view.email : null;
  const people = state.people.length
    ? `<div class="people"><span class="lbl">Who is it from?</span>${state.people.map((p) =>
      `<button class="person ${p.email === on ? 'on' : ''}" data-act="person" data-email="${esc(p.email)}" title="${esc(p.email)}">${avatar(p.name, p.email)}${esc(p.name)}</button>`).join('')}</div>`
    : '';
  return `<form class="search" data-submit="search"><input id="q" placeholder="Find an email: type a name or a word" aria-label="Find an email">
    <button type="submit">🔍 Find</button></form>${people}`;
};

const foldersHtml = () => {
  const sel = state.view.kind === 'folder' ? state.view.id : null;
  const btn = (f, extra = '') => `<button class="f ${sel === f.id ? 'sel' : ''} ${extra}" data-act="folder" data-id="${esc(f.id)}">
    <span class="ic">${f.ic || '📁'}</span>${esc(f.name)}${f.id === 'inbox' && state.unread ? `<span class="n">${state.unread > 99 ? '99+' : state.unread}</span>` : ''}</button>`;
  const mine = state.folders.filter((l) => !state.hiddenFolders.includes(l.id));
  return `${BUILT_IN.map((f) => btn(f)).join('')}
    ${mine.length ? `<div class="fh">My folders</div>${mine.map((l) => btn({ id: l.id, name: l.name.split('/').pop() }, l.name.includes('/') ? 'sub' : '')).join('')}` : ''}
    <div class="fh">Rescue</div>${btn(DELETED)}`;
};

const viewTitle = () => {
  const v = state.view;
  if (v.kind === 'search') return `Found ${state.items.length}${state.nextPageToken ? '+' : ''} emails <span class="sub">for "${esc(v.text)}"</span>`;
  if (v.kind === 'person') return `From ${esc(v.name)} <span class="sub">${state.items.length}${state.nextPageToken ? '+' : ''} emails</span>`;
  const name = folderName(v.id);
  const sub = v.id === 'inbox' && state.unread ? `<span class="sub">${state.unread} new</span>` : '';
  return `${esc(name)} ${sub}`;
};

// Highlight the words she searched for (text is escaped first, so this only adds <mark>).
const searchWords = () => (state.view.kind === 'search' ? state.view.text.toLowerCase().split(/\s+/).filter((w) => w.length > 1 && !w.includes(':')) : []);
const highlight = (text) => searchWords().reduce((html, w) =>
  html.replace(new RegExp(`(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'), '<mark>$1</mark>'), esc(text));

const rowHtml = (m) => {
  const who = state.view.kind === 'folder' && ['sent', 'drafts'].includes(state.view.id)
    ? `To: ${m.to.map(displayName).join(', ') || '(nobody yet)'}` : displayName(m.from);
  return `<button class="row ${m.unread ? 'unread' : ''} ${m.id === state.selectedId ? 'sel' : ''}" data-act="open" data-id="${esc(m.id)}">
    <div class="who">${esc(who)}</div><div class="when">${m.hasAttachment ? '📎 ' : ''}${esc(shortWhen(m.date))}</div>
    <div class="subj">${highlight(m.subject || '(no subject)')}</div><div class="prev">${highlight(m.snippet)}</div></button>`;
};

const listHtml = () => {
  const searching = state.view.kind !== 'folder';
  const head = `<div class="listhead">${viewTitle()}</div>`;
  const banner = searching ? `<div class="banner">🔍 ${state.view.kind === 'search' ? 'Searching all your email, every folder.' : 'Every email from this person.'}
    <button class="btn" data-act="clearSearch">✖ Back to Inbox</button></div>` : '';
  if (state.loading && !state.items.length) return `${head}${banner}<div class="loading">Getting your emails...</div>`;
  if (!state.items.length) {
    const why = searching ? 'Nothing found. Try a different word, or just part of a name.' : 'There are no emails here.';
    return `${head}${banner}<div class="empty">${why}</div>`;
  }
  const groups = state.items.reduce((acc, m) => {
    const g = groupOf(m.date);
    const last = acc[acc.length - 1];
    return last && last.g === g ? [...acc.slice(0, -1), { g, items: [...last.items, m] }] : [...acc, { g, items: [m] }];
  }, []);
  return `${head}${banner}${groups.map(({ g, items }) => `<div class="grp">${g}</div>${items.map(rowHtml).join('')}`).join('')}
    ${state.nextPageToken ? '<button class="btn more" data-act="more">Show more emails</button>' : ''}`;
};

const frameDoc = (msg, showImages) => `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${showImages ? 'https:' : ''}; style-src 'unsafe-inline'; font-src data:">
<base target="_blank"><style>body{font-family:'Segoe UI',Arial,sans-serif;font-size:20px;line-height:1.6;color:#1b1b1b;margin:0;overflow-wrap:anywhere}
img{max-width:100%;height:auto}pre{white-space:pre-wrap;font-family:inherit;margin:0}a{color:#0f6cbd}mark{background:#ffe58a}</style></head>
<body>${msg.html != null ? msg.html : `<pre>${linkify(highlight(msg.text || ''))}</pre>`}</body></html>`;

const readingHtml = () => {
  const msg = state.message;
  if (!msg) {
    return state.selectedId ? '<div class="placeholder">Opening...</div>'
      : '<div class="placeholder">Click an email on the left to read it here.</div>';
  }
  const where = state.view.kind !== 'folder' ? (() => {
    const l = msg.labelIds;
    const f = l.includes('TRASH') ? 'Deleted' : l.includes('INBOX') ? 'Inbox' : l.includes('SENT') ? 'Sent'
      : (state.folders.find((x) => l.includes(x.id)) || { name: '' }).name.split('/').pop();
    return f ? ` &nbsp;·&nbsp; In folder: ${esc(f)}` : '';
  })() : '';
  const pics = !state.showImages && hasRemoteImages(msg.html)
    ? '<div class="picbar">🖼️ Pictures in this email are hidden to protect your privacy.<button class="btn" data-act="showPics">Show pictures</button></div>' : '';
  const atts = msg.attachments.length ? `<div class="att">${msg.attachments.map((a, i) => `<div class="card">
      <div><div class="fname">${esc(a.filename)}</div><div class="ftype">${fileKind(a)}, ${sizeText(a.size)}</div></div>
      ${isSafeFile(a.filename) ? `<button class="btn" data-act="openAtt" data-i="${i}">Open</button><button class="btn" data-act="printAtt" data-i="${i}">Print</button>`
    : '<span class="ftype" title="Programs and similar files can harm your computer">🔒 Not safe to open</span>'}</div>`).join('')}</div>` : '';
  const main = inDeleted()
    ? '<button class="btn fill" data-act="putBack">↶ Put it back</button>'
    : '<button class="btn fill" data-act="reply">↩️ Reply</button><button class="btn" data-act="forward">➡️ Forward</button>';
  return `<h1>${esc(msg.subject || '(no subject)')}</h1>
    <div class="from">${avatar(msg.from.name, msg.from.email)}<div><div class="nm">${esc(displayName(msg.from))}</div>
    <div class="meta">${esc(msg.from.name ? msg.from.email : '')} &nbsp;·&nbsp; ${esc(longWhen(msg.date))}${where}</div></div></div>
    ${pics}<iframe class="bodyframe" sandbox="allow-popups allow-popups-to-escape-sandbox" title="Email" data-key="${esc(msg.id)}-${state.showImages}"></iframe>${atts}
    <div class="actions">${main}</div>`;
};

const composeSkeleton = (c) => `<div class="compose" style="display:flex;flex-direction:column;flex:1;min-height:0">
  <h1>${c.inReplyTo ? 'Reply' : c.draftId ? 'Finish your email' : /^fwd?:/i.test(c.subject) ? 'Forward' : 'New email'}</h1>
  <label for="c-to">To</label>
  <div class="suggest"><div class="tobox"><span id="c-chips"></span><input id="c-to" autocomplete="off" placeholder="Type a name"></div><div id="c-dd"></div></div>
  <div class="hint" id="c-hint"></div>
  <label for="c-subject">Subject</label><input id="c-subject">
  <label for="c-text">Message</label><textarea id="c-text"></textarea>
  <div class="att" id="c-atts" style="margin-top:14px"></div>
  <div class="actions"><button class="btn go" data-act="send">Send</button><button class="btn" data-act="saveLater">Save for later</button>
  ${c.draftId ? '<button class="btn right" data-act="throwDraft">🗑️ Throw away</button>' : ''}
  <button class="btn ${c.draftId ? '' : 'right'}" data-act="cancel">Cancel</button></div></div>`;

const renderComposeParts = () => {
  const c = state.compose;
  if (!c) return;
  setHtml(document.getElementById('c-chips'), c.to.map((a, i) =>
    `<span class="chip">${esc(displayName(a))}<button data-act="removeTo" data-i="${i}" aria-label="Remove ${esc(displayName(a))}">✕</button></span>`).join(''));
  setHtml(document.getElementById('c-dd'), state.suggestions.length ? `<div class="dd">${state.suggestions.map((s, i) =>
    `<button class="opt ${i === state.sugIndex ? 'hi' : ''}" data-act="pickSug" data-i="${i}">${avatar(s.name, s.email, 'sm')}<div>${esc(s.name || s.email)}<br><span class="addr">${esc(s.email)}</span></div></button>`).join('')}</div>` : '');
  const hint = document.getElementById('c-hint');
  if (hint) { hint.textContent = c.hint || (c.to.length ? '' : 'Start typing a name. Pick the person from the list.'); hint.className = `hint ${c.hintErr ? 'err' : ''}`; }
  setHtml(document.getElementById('c-atts'), `${c.attachments.map((a, i) => `<span class="card"><span class="fname">📎 ${esc(a.filename)}</span>
    <span class="ftype">${sizeText(a.size || 0)}</span><button class="btn small" data-act="removeAtt" data-i="${i}">Remove</button></span>`).join('')}
    <button class="btn" data-act="addFiles">📎 Add a photo or file</button>`);
};

const dialogHtml = () => {
  const d = state.dialog;
  if (!d) return '';
  const box = (inner) => `<div class="overlay"><div class="dialog" role="dialog">${inner}</div></div>`;
  if (d.kind === 'delete') {
    const m = state.message;
    return box(`<h2>Delete this email?</h2><p>"${esc(m.subject || '(no subject)')}" from ${esc(displayName(m.from))} will go to the <b>Deleted</b> folder. You can get it back from there for 30 days.</p>
      <div class="b"><button class="btn" data-act="closeDialog">No, keep it</button><button class="btn red" data-act="confirmDelete">Yes, delete it</button></div>`);
  }
  if (d.kind === 'deleteDraft') {
    return box(`<h2>Throw away this draft?</h2><p>This unfinished email will be gone for good.</p>
      <div class="b"><button class="btn" data-act="closeDialog">No, keep it</button><button class="btn red" data-act="confirmDelete">Yes, throw it away</button></div>`);
  }
  if (d.kind === 'discard') {
    return box(`<h2>Stop writing this email?</h2><p>What you wrote will be lost. To keep it, press <b>Keep writing</b> and then <b>Save for later</b>.</p>
      <div class="b"><button class="btn fill" data-act="closeDialog">Keep writing</button><button class="btn red" data-act="discard">Throw it away</button></div>`);
  }
  if (d.kind === 'move') {
    const targets = [{ id: 'INBOX', name: 'Inbox' }, ...state.folders.filter((l) => !state.hiddenFolders.includes(l.id))];
    return box(`<h2>Move this email to:</h2><div class="choices">${targets.map((t) =>
      `<button class="btn" data-act="moveTo" data-target="${esc(t.id)}">📁 ${esc(t.name.split('/').pop())}</button>`).join('')}</div>
      <div class="b"><button class="btn" data-act="closeDialog">Cancel</button></div>`);
  }
  return box(`<h2>${esc(d.title)}</h2><p>${esc(d.text)}</p><div class="b"><button class="btn fill" data-act="closeDialog">OK</button></div>`);
};

const toastHtml = () => (state.toast ? `<div class="toast" role="status">${esc(state.toast.text)}${state.toast.undo ? '<button class="btn" data-act="undo">↶ Put it back</button>' : ''}</div>` : '');

const fullHtml = () => {
  if (state.phase === 'starting') return '<div class="full"><p>Opening My Email...</p></div>';
  if (state.phase === 'setup') {
    return `<div class="full"><h1>My Email is not set up yet</h1><p>This copy has no Google sign-in details. Louis: put <code>oauth.json</code>
      in the app folder or install a release build.</p></div>`;
  }
  if (state.phase === 'waiting') {
    return `<div class="full"><h1>Look at your web browser</h1><p>A Google page has opened. Choose your account and type your Google password there.
      When it says "All done", come back to this window.</p></div>`;
  }
  return `<div class="full"><h1>Welcome to My Email</h1><p>My Email needs you to sign in to your Gmail.
    If you are not sure, ask Louis to help. You only need to do this once.</p>
    ${state.signinError ? `<p class="signin-error" role="alert">${esc(state.signinError)}</p>` : ''}
    <button class="btn go" data-act="signIn">Sign in with Google</button></div>`;
};

const settingsHtml = () => {
  const d = state.settingsDraft;
  const chosen = new Set(d.people.map((p) => p.email));
  const sugg = state.topSenders.filter((p) => !chosen.has(p.email)).slice(0, 12);
  return `<div class="settings"><h1>Settings for Louis</h1>
    <div class="note">Opened with Ctrl + Shift + S. Mum does not need this page.</div>
    <div class="panel"><h2>"Who is it from?" people (${d.people.length} of 8)</h2>
      ${d.people.map((p, i) => `<div class="prow">${avatar(p.name, p.email)}<input data-person-name value="${esc(p.name)}" aria-label="Name for ${esc(p.email)}">
        <span class="addr">${esc(p.email)}</span><button class="btn small" data-act="removePerson" data-i="${i}">Remove</button></div>`).join('') || '<p>No people chosen yet. Add some from the suggestions below.</p>'}
      <h2 style="margin-top:20px">Suggestions (people who email her most)</h2>
      ${state.topSenders.length ? sugg.map((p) => `<div class="prow">${avatar(p.name, p.email)}<span>${esc(p.name || p.email)}</span>
        <span class="addr">${esc(p.email)} (${p.count})</span><button class="btn small" data-act="addPerson" data-email="${esc(p.email)}" ${d.people.length >= 8 ? 'disabled' : ''}>Add</button></div>`).join('') : '<div class="loading">Looking at recent mail...</div>'}
      <div style="margin-top:14px"><button class="btn fill" data-act="saveSettings">Save</button></div></div>
    <div class="panel"><h2>Folders to hide</h2>
      ${state.folders.map((f) => `<label class="check"><input type="checkbox" data-act="toggleFolder" data-id="${esc(f.id)}" ${d.hiddenFolders.includes(f.id) ? 'checked' : ''}>${esc(f.name)}</label>`).join('') || '<p>No folders.</p>'}
      <div style="margin-top:14px"><button class="btn fill" data-act="saveSettings">Save</button></div></div>
    <div class="panel"><h2>Account and version</h2><div style="font-size:17px;line-height:2">
      Signed in to Gmail as: <b>${esc(state.account)}</b> <button class="btn small" data-act="signInAgain">Sign in again</button><br>
      Version ${esc(state.version)} <button class="btn small" data-act="checkUpdate">Check for update now</button></div></div></div>`;
};

const render = () => {
  const app = document.getElementById('app');
  const mode = ['ready', 'settings'].includes(state.phase) ? state.phase : 'full';
  if (app.dataset.mode !== mode) {
    app.dataset.mode = mode;
    app.innerHTML = mode === 'ready'
      ? `<div class="topbar" id="top"></div><div id="bars"></div><div class="findbar" id="find"></div>
         <div class="main"><nav class="folders" id="folders"></nav><div class="list" id="list"></div><div class="read" id="right"></div></div>
         <div id="overlay"></div><div id="toast"></div>`
      : mode === 'settings'
        ? `<div class="topbar"><div class="appname">✉️ My Email</div><button class="tb primary right" data-act="closeSettings"><span class="ic">⬅️</span>Back to emails</button></div>
           <div id="bars"></div><div class="main" id="settings"></div><div id="overlay"></div><div id="toast"></div>`
        : '<div id="bars"></div><div class="main" id="full"></div><div id="overlay"></div><div id="toast"></div>';
  }
  setHtml(document.getElementById('overlay'), dialogHtml());
  setHtml(document.getElementById('toast'), toastHtml());
  // The update bar shows on every screen, so a copy stuck on sign-in can still be fixed by an update.
  setHtml(document.getElementById('bars'), barsHtml());
  if (mode === 'full') return setHtml(document.getElementById('full'), fullHtml());
  if (mode === 'settings') return setHtml(document.getElementById('settings'), settingsHtml());
  setHtml(document.getElementById('top'), topbarHtml());
  if (setHtml(document.getElementById('find'), findHtml())) document.getElementById('q').value = state.searchText;
  setHtml(document.getElementById('folders'), foldersHtml());
  setHtml(document.getElementById('list'), listHtml());
  const right = document.getElementById('right');
  if (state.compose) {
    if (right.dataset.compose !== String(state.compose.key)) {
      right.dataset.compose = String(state.compose.key);
      right._html = null;
      right.innerHTML = composeSkeleton(state.compose);
      document.getElementById('c-subject').value = state.compose.subject;
      document.getElementById('c-text').value = state.compose.text;
    }
    renderComposeParts();
  } else {
    right.dataset.compose = '';
    if (setHtml(right, readingHtml())) {
      const frame = right.querySelector('iframe.bodyframe');
      if (frame) frame.srcdoc = frameDoc(state.message, state.showImages);
    }
  }
};

// ---------- Events ----------

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  if (el.type === 'checkbox') return;
  e.preventDefault();
  const fn = actions[el.dataset.act];
  if (fn) fn(el.dataset);
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.type === 'checkbox' && el.dataset.act) actions[el.dataset.act](el.dataset);
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  const act = e.target.dataset.submit;
  if (act) actions[act]();
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'q') { state = { ...state, searchText: el.value }; return; }
  if (!state.compose) return;
  if (el.id === 'c-subject') state = { ...state, compose: { ...state.compose, subject: el.value, dirty: true } };
  if (el.id === 'c-text') state = { ...state, compose: { ...state.compose, text: el.value, dirty: true } };
  if (el.id === 'c-to') {
    state = { ...state, compose: { ...state.compose, toInput: el.value, dirty: true }, suggestions: [], sugIndex: 0 };
    state = { ...state, suggestions: suggestFor(el.value) };
    renderComposeParts();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && (e.key === 'S' || e.key === 's')) { e.preventDefault(); openSettings(); return; }
  if (e.key === 'Escape' && state.dialog) { set({ dialog: null }); return; }
  if (e.target.id !== 'c-to' || !state.compose) return;
  const n = state.suggestions.length;
  if (e.key === 'ArrowDown' && n) { e.preventDefault(); state = { ...state, sugIndex: (state.sugIndex + 1) % n }; renderComposeParts(); }
  if (e.key === 'ArrowUp' && n) { e.preventDefault(); state = { ...state, sugIndex: (state.sugIndex - 1 + n) % n }; renderComposeParts(); }
  if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
    const typed = e.target.value.trim().replace(/[,;]$/, '');
    if (n) { e.preventDefault(); addRecipient(state.suggestions[state.sugIndex]); } else if (isEmail(typed)) { e.preventDefault(); addRecipient({ email: typed.toLowerCase(), name: '' }); }
    else if (e.key === 'Enter') e.preventDefault();
  }
  if (e.key === 'Backspace' && !e.target.value && state.compose.to.length) {
    setCompose({ to: state.compose.to.slice(0, -1) });
  }
});

window.mail.onUpdateReady((version) => set({ updateReady: version }));
window.addEventListener('online', () => state.offline && actions.retry());

render();
start();
