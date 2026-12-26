// Files kept in the app's own folder: settings (plain JSON) and the Google sign-in (encrypted by Windows).
'use strict';

const fs = require('fs');
const path = require('path');

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
};

const DEFAULT_SETTINGS = { people: [], hiddenFolders: [], recipientsCache: [], recipientsUpdatedAt: 0 };

const createStore = ({ dir, safeStorage, allowPlaintext }) => {
  const settingsFile = path.join(dir, 'settings.json');
  const tokenFile = path.join(dir, 'signin.bin');

  const canEncrypt = () => safeStorage.isEncryptionAvailable();

  const loadSettings = () => ({ ...DEFAULT_SETTINGS, ...readJson(settingsFile, {}) });
  const saveSettings = (patch) => {
    const next = { ...loadSettings(), ...patch };
    writeJson(settingsFile, next);
    return next;
  };

  const loadTokens = () => {
    try {
      const buf = fs.readFileSync(tokenFile);
      if (canEncrypt()) return JSON.parse(safeStorage.decryptString(buf));
      return allowPlaintext ? JSON.parse(buf.toString('utf8')) : null;
    } catch { return null; }
  };

  const saveTokens = (tokens) => {
    fs.mkdirSync(dir, { recursive: true });
    const text = JSON.stringify(tokens);
    if (canEncrypt()) fs.writeFileSync(tokenFile, safeStorage.encryptString(text));
    else if (allowPlaintext) fs.writeFileSync(tokenFile, text);
    else throw new Error('ENCRYPTION_UNAVAILABLE');
  };

  const clearTokens = () => { try { fs.unlinkSync(tokenFile); } catch { /* already gone */ } };

  return { loadSettings, saveSettings, loadTokens, saveTokens, clearTokens };
};

// Google client ID and secret: environment first (development), then the file the release build ships.
const loadOAuthConfig = (candidates) =>
  process.env.MYEMAIL_CLIENT_ID
    ? { clientId: process.env.MYEMAIL_CLIENT_ID, clientSecret: process.env.MYEMAIL_CLIENT_SECRET || '' }
    : candidates.map((f) => readJson(f, null)).find((c) => c && c.clientId) || null;

module.exports = { createStore, loadOAuthConfig, readJson, writeJson };
