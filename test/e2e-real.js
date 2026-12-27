// End-to-end test against a REAL Gmail account. Safe by design:
// - it only sends to the account's own address,
// - it only changes, moves or deletes emails whose subject carries this run's tag,
// - it reads the rest of the mailbox only to check lists load, and prints no names, subjects or addresses,
// - at the end it moves its test emails to the Bin and removes its test folder.
// Needs a Gmail access token supplied outside the code (MYEMAIL_STATIC_TOKEN, or a proxy that adds it).
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { _electron: electron } = require('playwright-core');
const { PNG } = require('./mock-gmail');

const OUT = path.resolve(process.env.E2E_OUT || 'e2e-real-out');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const LOG = path.join(OUT, 'app-actions.log');
const PICK = path.join(OUT, 'pick.txt');
const TOKEN = process.env.MYEMAIL_STATIC_TOKEN || 'proxy-supplies-this';
const TAG = `myemailtest${crypto.randomBytes(3).toString('hex')}`;
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const readLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const lastLog = (action) => readLog().filter((e) => e.action === action).pop();

const api = async (method, p, body) => {
  const res = await fetch(`${API}${p}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`API ${method} ${p.split('?')[0]} -> ${res.status}`);
  return res.status === 204 ? null : res.json();
};
const find = async (q) => (await api('GET', `/messages?q=${encodeURIComponent(q)}&maxResults=50`)).messages || [];
const meta = (id) => api('GET', `/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To`);
const full = (id) => api('GET', `/messages/${id}?format=full`);
const header = (m, n) => ((m.payload.headers || []).find((h) => h.name.toLowerCase() === n.toLowerCase()) || {}).value || '';
const partsOf = (p) => (p.parts ? p.parts.flatMap(partsOf) : [p]);
const waitFor = async (fn, what, ms = 90000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(3000);
  }
};

(async () => {
  const profile = await api('GET', '/profile');
  const me = profile.emailAddress;
  console.log(`Run tag: ${TAG}. Account reached (address not printed). Messages in account: ${profile.messagesTotal}.`);
  const testLabel = await api('POST', '/labels', { name: `My Email test ${TAG}` });
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'myemail-real-'));

  const app = await electron.launch({
    executablePath: process.env.E2E_EXE || require('electron'),
    args: process.env.E2E_EXE ? [] : ['--no-sandbox', path.join(__dirname, '..')],
    env: { ...process.env, MYEMAIL_USERDATA: userData, MYEMAIL_STATIC_TOKEN: TOKEN, MYEMAIL_TEST_LOG: LOG, MYEMAIL_TEST_PICK_FILE: PICK, MYEMAIL_ALLOW_PLAINTEXT: '1' },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1600, height: 960 });
  page.on('pageerror', (e) => results.push({ name: 'page error', ok: false, error: String(e) }));

  const step = async (name, fn) => {
    const t = Date.now();
    try { await fn(); results.push({ name, ok: true, secs: Math.round((Date.now() - t) / 1000) }); } catch (err) {
      results.push({ name, ok: false, error: String(err.message || err).split('\n')[0] });
      // Only the reading pane, and only when it shows one of this run's own test emails.
      const h1 = await page.locator('#right h1').textContent({ timeout: 1000 }).catch(() => '');
      if (h1.includes(TAG)) await page.locator('#right').screenshot({ path: path.join(OUT, `FAIL-${results.length}.png`) }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
    }
  };
  const toolbar = (label) => page.locator('#top .tb', { hasText: label });
  const folder = (name) => page.locator('#folders .f', { hasText: new RegExp(`^\\s*\\S*\\s*${name}`) }).first();
  const toast = page.locator('.toast');
  const subjRow = (subject) => page.locator('#list .row').filter({ has: page.locator('.subj', { hasText: new RegExp(`^${subject}$`) }) });
  const searchApp = async (text) => {
    await page.locator('#q').fill(text);
    await page.locator('#q').press('Enter');
  };
  const searchUntil = (text, subject) => waitFor(async () => {
    await searchApp(text);
    await page.waitForSelector('#list .row, #list .empty', { timeout: 20000 });
    return (await subjRow(subject).count()) > 0;
  }, `"${subject}" in search`);
  const open = async (subject) => {
    await subjRow(subject).first().click();
    await page.locator('#right h1', { hasText: subject }).waitFor();
  };
  let original = null;

  await step('Opens straight to her Inbox and lists real mail', async () => {
    await page.locator('#list .row, #list .empty').first().waitFor({ timeout: 30000 });
    console.log(`  inbox rows on first page: ${await page.locator('#list .row').count()}`);
  });

  await step('Folders list, Offers, Sent, Drafts and Deleted all load', async () => {
    console.log(`  her own folders found: ${await page.locator('#folders .f').count() - 5}`);
    for (const f of ['Offers', 'Sent', 'Drafts', 'Deleted', 'Inbox']) {
      await folder(f).click();
      await page.locator('#list .row, #list .empty').first().waitFor({ timeout: 30000 });
    }
  });

  await step('Show more emails loads the next page', async () => {
    const more = page.getByRole('button', { name: 'Show more emails' });
    if (await more.count() === 0) { console.log('  (inbox has one page only; skipped)'); return; }
    const before = await page.locator('#list .row').count();
    await more.click();
    await waitFor(async () => (await page.locator('#list .row').count()) > before, 'more rows', 30000);
  });

  await step('Settings: suggestions from real mail; a person button lists their emails', async () => {
    await page.keyboard.press('Control+Shift+S');
    await page.locator('.prow button', { hasText: 'Add' }).first().waitFor({ timeout: 60000 });
    await page.locator('.prow button', { hasText: 'Add' }).first().click();
    await page.getByRole('button', { name: 'Save' }).first().click();
    await toast.filter({ hasText: 'Settings saved' }).waitFor();
    await page.getByRole('button', { name: /Back to emails/ }).click();
    await page.locator('.person').first().click();
    await page.locator('#list .row').first().waitFor({ timeout: 30000 });
    // Put settings back to empty.
    await page.keyboard.press('Control+Shift+S');
    await page.locator('.prow button', { hasText: 'Remove' }).first().click();
    await page.getByRole('button', { name: 'Save' }).first().click();
    await page.getByRole('button', { name: /Back to emails/ }).click();
  });

  await step('Name suggestions come from people she has written to', async () => {
    const res = await page.evaluate(() => window.mail.recipients());
    assert(res.ok && res.value.length > 0, 'no past recipients found');
    const first = res.value[0];
    await toolbar('New email').click();
    await page.locator('#c-to').type(first.email.slice(0, 3));
    await page.locator('.dd .opt').first().waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Throw it away' }).click().catch(() => {});
  });

  await step('Write a new email to herself with a photo, and send it', async () => {
    const photo = path.join(OUT, 'test-photo.png');
    fs.writeFileSync(photo, PNG);
    fs.writeFileSync(PICK, photo);
    await toolbar('New email').click();
    await page.locator('#c-to').type(me);
    await page.locator('#c-to').press('Enter');
    await page.locator('#c-subject').fill(`${TAG} photo`);
    await page.locator('#c-text').fill(`Test from My Email (${TAG}). Safe to delete.`);
    await page.getByRole('button', { name: /Add a photo or file/ }).click();
    await page.locator('#c-atts .card', { hasText: 'test-photo.png' }).waitFor();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor({ timeout: 60000 });
    const hit = await waitFor(async () => (await find(`subject:"${TAG} photo"`))[0], 'sent email in Gmail');
    original = await full(hit.id);
    const files = partsOf(original.payload).map((p) => p.filename).filter(Boolean);
    assert(files.includes('test-photo.png'), `attachment missing in Gmail: ${files}`);
  });

  await step('Search finds the new email and it opens', async () => {
    await searchUntil(TAG, `${TAG} photo`);
    await open(`${TAG} photo`);
    await page.frameLocator('iframe.bodyframe').getByText('Safe to delete').waitFor();
    assert(await page.locator('#list mark').count() > 0, 'search words not highlighted');
  });

  await step('Open and print the photo attachment', async () => {
    await page.locator('.card', { hasText: 'test-photo.png' }).getByRole('button', { name: 'Open' }).click();
    await waitFor(async () => lastLog('openPath') && lastLog('openPath').filename === 'test-photo.png', 'open', 20000);
    assert(fs.readFileSync(lastLog('openPath').file).equals(PNG), 'downloaded photo differs from what was sent');
    const n = readLog().filter((x) => x.action === 'print').length;
    await page.locator('.card', { hasText: 'test-photo.png' }).getByRole('button', { name: 'Print' }).click();
    await waitFor(async () => readLog().filter((x) => x.action === 'print').length > n, 'print', 20000);
  });

  await step('Print the email', async () => {
    const n = readLog().filter((x) => x.action === 'print').length;
    await toolbar('Print').click();
    await waitFor(async () => readLog().filter((x) => x.action === 'print').length > n, 'print', 20000);
  });

  await step('Reply stays in the same conversation', async () => {
    await toolbar('Reply').click();
    await page.locator('#c-text').press('Control+Home');
    await page.locator('#c-text').type(`Reply test ${TAG}. `);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor({ timeout: 60000 });
    const reply = await waitFor(async () => (await find(`subject:"Re: ${TAG} photo"`))[0], 'reply in Gmail');
    const m = await meta(reply.id);
    assert(m.threadId === original.threadId, 'reply is in a different conversation');
    assert(header(m, 'In-Reply-To') === header(original, 'Message-ID'), 'In-Reply-To does not match');
  });

  await step('Forward keeps the photo', async () => {
    await searchUntil(TAG, `${TAG} photo`);
    await open(`${TAG} photo`);
    await toolbar('Forward').click();
    await page.locator('#c-to').type(me);
    await page.locator('#c-to').press('Enter');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor({ timeout: 60000 });
    const fwd = await waitFor(async () => (await find(`subject:"Fwd: ${TAG} photo"`))[0], 'forward in Gmail');
    const files = partsOf((await full(fwd.id)).payload).map((p) => p.filename).filter(Boolean);
    assert(files.includes('test-photo.png'), 'forward lost the attachment');
  });

  await step('Mark unread', async () => {
    await searchUntil(TAG, `${TAG} photo`);
    await open(`${TAG} photo`);
    await toolbar('Mark unread').click();
    await toast.filter({ hasText: 'Marked as unread' }).waitFor();
    const m = await meta(original.id);
    assert(m.labelIds.includes('UNREAD'), 'not unread in Gmail');
  });

  // Gmail files mail you send yourself under Sent only. Put the test email in the Inbox,
  // as if it had arrived from someone else, so the Inbox actions can be tested on it.
  await api('POST', `/messages/${original.id}/modify`, { addLabelIds: ['INBOX'], removeLabelIds: [] });

  await step('Move to a folder and put it back', async () => {
    await folder('Inbox').click();
    await waitFor(async () => (await subjRow(`${TAG} photo`).count()) > 0, 'test email in Inbox list', 60000);
    await open(`${TAG} photo`);
    await toolbar('Move to folder').click();
    await page.locator('.dialog .btn', { hasText: TAG }).click();
    await toast.filter({ hasText: 'Moved to' }).waitFor();
    let m = await meta(original.id);
    assert(m.labelIds.includes(testLabel.id) && !m.labelIds.includes('INBOX'), 'labels wrong after move');
    await toast.getByRole('button', { name: /Put it back/ }).click();
    await toast.filter({ hasText: 'Put back' }).waitFor();
    m = await meta(original.id);
    assert(m.labelIds.includes('INBOX') && !m.labelIds.includes(testLabel.id), 'undo move failed');
  });

  await step('Delete asks first; Put it back and the Deleted folder both rescue it', async () => {
    await folder('Inbox').click();
    await waitFor(async () => (await subjRow(`${TAG} photo`).count()) > 0, 'test email in Inbox list', 60000);
    await open(`${TAG} photo`);
    await toolbar('Delete').click();
    await page.getByRole('button', { name: 'Yes, delete it' }).click();
    await toast.filter({ hasText: 'moved to Deleted' }).waitFor();
    assert((await meta(original.id)).labelIds.includes('TRASH'), 'not in Bin');
    await toast.getByRole('button', { name: /Put it back/ }).click();
    await toast.filter({ hasText: 'Put back' }).waitFor();
    assert(!(await meta(original.id)).labelIds.includes('TRASH'), 'not restored');
    await folder('Inbox').click();
    await waitFor(async () => (await subjRow(`${TAG} photo`).count()) > 0, 'test email back in Inbox', 60000);
    await open(`${TAG} photo`);
    await toolbar('Delete').click();
    await page.getByRole('button', { name: 'Yes, delete it' }).click();
    await folder('Deleted').click();
    await waitFor(async () => (await subjRow(`${TAG} photo`).count()) > 0, 'test email in Deleted', 60000);
    await open(`${TAG} photo`);
    await page.locator('#right').getByRole('button', { name: /Put it back/ }).click();
    await toast.filter({ hasText: 'Put back' }).waitFor();
    const m = await meta(original.id);
    assert(!m.labelIds.includes('TRASH') && m.labelIds.includes('INBOX'), 'rescue from Deleted failed');
  });

  await step('Save for later, finish from Drafts, send', async () => {
    await toolbar('New email').click();
    await page.locator('#c-to').type(me);
    await page.locator('#c-to').press('Enter');
    await page.locator('#c-subject').fill(`${TAG} draft`);
    await page.locator('#c-text').fill('First half');
    await page.getByRole('button', { name: 'Save for later' }).click();
    await toast.filter({ hasText: 'Saved in Drafts' }).waitFor({ timeout: 30000 });
    await folder('Drafts').click();
    await waitFor(async () => (await subjRow(`${TAG} draft`).count()) > 0, 'draft listed', 60000);
    await subjRow(`${TAG} draft`).first().click();
    await page.getByText('Finish your email').waitFor();
    assert(await page.locator('#c-text').inputValue() === 'First half', 'draft text not loaded');
    await page.locator('#c-text').fill('First half, and the second half.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor({ timeout: 60000 });
    await waitFor(async () => {
      const hits = await find(`in:sent subject:"${TAG} draft"`);
      if (!hits.length) return false;
      const m = await full(hits[0].id);
      return JSON.stringify(m.payload).includes(Buffer.from('second half').toString('base64').slice(0, 8)) || m.snippet.includes('second half');
    }, 'finished draft in Sent');
  });

  await step('Throw away a draft', async () => {
    await toolbar('New email').click();
    await page.locator('#c-to').type(me);
    await page.locator('#c-to').press('Enter');
    await page.locator('#c-subject').fill(`${TAG} throwaway`);
    await page.locator('#c-text').fill('Not needed');
    await page.getByRole('button', { name: 'Save for later' }).click();
    await toast.filter({ hasText: 'Saved in Drafts' }).waitFor({ timeout: 30000 });
    await folder('Drafts').click();
    await waitFor(async () => (await subjRow(`${TAG} throwaway`).count()) > 0, 'draft listed', 60000);
    await subjRow(`${TAG} throwaway`).first().click();
    await page.getByRole('button', { name: /Throw away/ }).click();
    await page.getByRole('button', { name: 'Yes, throw it away' }).click();
    await toast.filter({ hasText: 'Draft thrown away' }).waitFor();
    const drafts = (await api('GET', '/drafts?maxResults=100')).drafts || [];
    const subjects = await Promise.all(drafts.map(async (d) => header(await meta(d.message.id), 'Subject')));
    assert(!subjects.includes(`${TAG} throwaway`), 'draft still in Gmail');
  });

  await step('No unexpected errors logged by the app', async () => {
    const errs = readLog().filter((x) => x.action === 'error' && !['NOT_SAFE'].includes(x.code));
    assert(!errs.length, JSON.stringify(errs.map((e) => [e.handler, e.code])));
  });

  await app.close();

  // Clean up: everything this run made goes to the Bin, and the test folder is removed.
  const leftovers = await find(`${TAG} in:anywhere`);
  await Promise.all(leftovers.map((m) => api('POST', `/messages/${m.id}/trash`).catch(() => null)));
  await api('DELETE', `/labels/${testLabel.id}`).catch(() => null);
  console.log(`Cleanup: ${leftovers.length} test emails moved to the Bin; test folder removed.`);

  const report = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `\n      ${r.error}`}`).join('\n');
  fs.writeFileSync(path.join(OUT, 'report.txt'), `${report}\nTag: ${TAG}\n`);
  console.log(report);
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
