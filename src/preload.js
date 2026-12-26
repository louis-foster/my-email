// The only doorway from the screen to the rest of the app.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CALLS = [
  'state', 'signIn', 'profile', 'folders', 'list', 'unread', 'get', 'markRead', 'markUnread', 'trash', 'untrash',
  'move', 'deleteDraft', 'send', 'saveDraft', 'pickFiles', 'openAttachment', 'printAttachment', 'printMessage',
  'openLink', 'replyDraft', 'recipients', 'topSenders', 'saveSettings', 'installUpdate', 'checkUpdate',
];

contextBridge.exposeInMainWorld('mail', {
  ...Object.fromEntries(CALLS.map((name) => [name, (...args) => ipcRenderer.invoke(name, ...args)])),
  onUpdateReady: (fn) => ipcRenderer.on('update-ready', (_e, version) => fn(version)),
});
