// In-app updates from GitHub Releases. Downloads quietly, then the screen shows "Install now".
'use strict';

const setupUpdates = ({ app, send, log }) => {
  if (!app.isPackaged) return { install: async () => false, check: async () => false };
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false; // only when she presses Install now
  autoUpdater.on('update-downloaded', (info) => { log({ action: 'update-downloaded', version: info.version }); send('update-ready', info.version); });
  autoUpdater.on('error', (err) => log({ action: 'update-error', message: String(err && err.message) }));
  const check = () => autoUpdater.checkForUpdates().then((r) => Boolean(r && r.updateInfo)).catch(() => false);
  check();
  setInterval(check, 4 * 60 * 60 * 1000);
  return {
    check,
    install: async () => { setImmediate(() => autoUpdater.quitAndInstall(true, true)); return true; },
  };
};

module.exports = { setupUpdates };
