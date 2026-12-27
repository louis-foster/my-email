// Google sign-in for a desktop app: loopback redirect with PKCE.
'use strict';

const http = require('http');
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';

const fail = (code, detail = '') => Object.assign(new Error(detail ? `${code} ${detail}` : code), { code });

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const DONE_PAGE = (ok) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>My Email</title></head>
<body style="font-family:Segoe UI,Arial,sans-serif;font-size:24px;text-align:center;padding:80px;color:#1b1b1b">
<h1 style="color:${ok ? '#107c10' : '#b3261e'}">${ok ? 'All done. You are signed in.' : 'Sign-in did not finish.'}</h1>
<p>${ok ? 'You can close this window and go back to My Email.' : 'Close this window and ask Louis for help.'}</p></body></html>`;

// Opens Google's sign-in page and waits for it to come back to a one-off local address.
const signIn = ({ clientId, clientSecret, authUrl, tokenUrl, openExternal, fetchImpl = fetch, timeoutMs = 10 * 60 * 1000 }) =>
  new Promise((resolve, reject) => {
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    let redirectUri = '';
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      const ok = url.searchParams.get('state') === state && url.searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DONE_PAGE(Boolean(ok)));
      server.close();
      clearTimeout(timer);
      if (!ok) {
        const why = url.searchParams.get('error');
        reject(why === 'access_denied' ? fail('SIGN_IN_CANCELLED') : fail('SIGN_IN_FAILED', why || 'no code'));
        return;
      }
      try {
        const tokenRes = await fetchImpl(tokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code: url.searchParams.get('code'), client_id: clientId, client_secret: clientSecret,
            code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri,
          }).toString(),
        });
        const tokens = await tokenRes.json().catch(() => ({}));
        // Only Google's error words go into the message, never a token.
        const googleSaid = `${tokenRes.status} ${tokens.error || ''} ${tokens.error_description || ''}`.trim();
        const granted = String(tokens.scope || SCOPE).split(' ');
        if (!tokenRes.ok) reject(fail('SIGN_IN_FAILED', `token exchange: ${googleSaid}`));
        else if (!granted.includes(SCOPE)) reject(fail('NO_GMAIL_PERMISSION', `granted: ${granted.join(' ')}`));
        else if (!tokens.refresh_token) reject(fail('SIGN_IN_FAILED', 'Google sent no refresh token'));
        else resolve({ ...tokens, expires_at: Date.now() + (tokens.expires_in || 3600) * 1000 });
      } catch (e) { reject(fail('SIGN_IN_FAILED', [e.message, e.cause && (e.cause.code || e.cause.message)].filter(Boolean).join(' | '))); }
    });
    const timer = setTimeout(() => { server.close(); reject(fail('SIGN_IN_FAILED', 'timed out')); }, timeoutMs);
    server.listen(0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
      const params = new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      openExternal(`${authUrl}?${params}`);
    });
  });

// Returns a fresh access token from a refresh token. Throws code SIGNED_OUT when Google revoked it.
const refresh = async ({ clientId, clientSecret, tokenUrl, refreshToken, fetchImpl = fetch }) => {
  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token',
    }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (body.error === 'invalid_grant' || body.error === 'unauthorized_client' || res.status === 401) {
    const err = new Error('SIGNED_OUT');
    err.code = 'SIGNED_OUT';
    throw err;
  }
  if (!res.ok) throw new Error(`REFRESH_FAILED ${res.status}`);
  return { access_token: body.access_token, expires_at: Date.now() + (body.expires_in || 3600) * 1000 };
};

module.exports = { signIn, refresh, SCOPE };
