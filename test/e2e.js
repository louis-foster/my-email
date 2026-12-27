// End-to-end test: launches the real app against the fake Gmail and uses it like a person would.
// Run: xvfb-run -a node test/e2e.js   (screenshots and a report go to E2E_OUT, default ./e2e-out)
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright-core');
const { createMock, seed, PNG } = require('./mock-gmail');

const OUT = path.resolve(process.env.E2E_OUT || 'e2e-out');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const LOG = path.join(OUT, 'app-actions.log');
const PICK = path.join(OUT, 'pick.txt');
const results = [];

const readLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []);
const lastLog = (action) => readLog().filter((e) => e.action === action).pop();
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

(async () => {
  const mock = createMock();
  const ids = seed(mock);
  await new Promise((r) => mock.server.listen(0, '127.0.0.1', r));
  const port = mock.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'myemail-e2e-'));

  const app = await electron.launch({
    // E2E_EXE runs the installed Windows app instead of the source.
    executablePath: process.env.E2E_EXE || require('electron'),
    args: process.env.E2E_EXE ? [] : ['--no-sandbox', path.join(__dirname, '..')],
    env: {
      ...process.env,
      MYEMAIL_USERDATA: userData, MYEMAIL_GMAIL_BASE: base, MYEMAIL_AUTH_URL: `${base}/authorize`,
      MYEMAIL_TOKEN_URL: `${base}/token`, MYEMAIL_CLIENT_ID: 'test-client', MYEMAIL_CLIENT_SECRET: 'test-secret',
      MYEMAIL_FOLLOW_SIGNIN: '1', MYEMAIL_ALLOW_PLAINTEXT: '1', MYEMAIL_TEST_LOG: LOG, MYEMAIL_TEST_PICK_FILE: PICK,
    },
  });
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1600, height: 960 });
  page.on('pageerror', (e) => results.push({ name: 'page error', ok: false, error: String(e) }));

  let shotN = 0;
  const shot = (name) => page.screenshot({ path: path.join(OUT, `${String(++shotN).padStart(2, '0')}-${name}.png`) });
  const step = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); } catch (err) {
      results.push({ name, ok: false, error: String(err.message || err).split('\n')[0] });
      await shot(`FAIL-${name.replace(/\W+/g, '-')}`).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
    }
  };
  const row = (subject) => page.locator('#list .row', { hasText: subject });
  const toolbar = (label) => page.locator('#top .tb', { hasText: label });
  const folder = (name) => page.locator('#folders .f', { hasText: new RegExp(`^\\s*\\S*\\s*${name}`) }).first();
  const toast = page.locator('.toast');
  const sentMessages = () => mock.state.messages.filter((m) => m.labelIds.includes('SENT') && m.raw);
  const hv = (m, n) => mock.hv(m.payload.headers, n);
  const openMsg = async (subject) => { await row(subject).first().click(); await page.locator('#right h1', { hasText: subject }).waitFor(); };

  await step('First start asks her to sign in', async () => {
    await page.getByText('Welcome to My Email').waitFor({ timeout: 15000 });
    await shot('sign-in');
  });

  await step('Sign in with Google (loopback + PKCE) lands on the Inbox', async () => {
    await page.getByRole('button', { name: 'Sign in with Google' }).click();
    await page.locator('#list .row').first().waitFor({ timeout: 15000 });
    const open = lastLog('openExternal');
    assert(open && /code_challenge_method=S256/.test(open.url) && /scope=.*gmail\.modify/.test(open.url), 'sign-in URL lacks PKCE or scope');
    assert(fs.existsSync(path.join(userData, 'signin.bin')), 'sign-in was not saved');
  });

  await step('Inbox shows real mail incl. Updates, hides Promotions and Social', async () => {
    for (const s of ['Photos from the weekend', 'Christmas plans', 'Your appointment reminder']) await row(s).waitFor();
    assert(await row('50% off everything').count() === 0, 'promotion shown in Inbox');
    assert(await row('friend requests').count() === 0, 'social shown in Inbox');
    await page.locator('#folders .f.sel .n', { hasText: '3' }).waitFor();
    await shot('inbox');
  });

  await step('Offers and newsletters folder holds Promotions and Social', async () => {
    await folder('Offers').click();
    await row('50% off everything').waitFor();
    await row('friend requests').waitFor();
    assert(await row('Christmas plans').count() === 0, 'primary mail in Offers');
    await folder('Inbox').click();
    await row('Christmas plans').waitFor();
  });

  await step('Opening an unread email marks it read and lowers the count', async () => {
    await openMsg('Photos from the weekend');
    await page.locator('#folders .f.sel .n', { hasText: '2' }).waitFor();
    const m = mock.state.messages.find((x) => hv(x, 'Subject') === 'Photos from the weekend');
    assert(!m.labelIds.includes('UNREAD'), 'not marked read in Gmail');
    await page.locator('.card', { hasText: 'garden.png' }).waitFor();
    await shot('reading-with-attachments');
  });

  await step('Open a photo attachment', async () => {
    await page.locator('.card', { hasText: 'garden.png' }).getByRole('button', { name: 'Open' }).click();
    await page.waitForTimeout(500);
    const e = lastLog('openPath');
    assert(e && e.filename === 'garden.png' && fs.readFileSync(e.file).equals(PNG), 'photo not saved/opened correctly');
  });

  await step('A program attachment (.exe) is refused', async () => {
    const card = page.locator('.card', { hasText: 'free-game.exe' });
    await card.getByText('Not safe to open').waitFor();
    assert(await card.getByRole('button').count() === 0, 'exe card offers buttons');
    // Backstop: even if asked directly, the main process refuses.
    const res = await page.evaluate(() => window.mail.openAttachment('x', { filename: 'free-game.exe', attachmentId: 'a' }));
    assert(res.ok === false && res.code === 'NOT_SAFE', 'main process did not refuse');
    assert(!readLog().some((x) => x.action === 'openPath' && x.filename === 'free-game.exe'), 'exe was opened');
  });

  await step('Print a photo attachment', async () => {
    const before = readLog().filter((x) => x.action === 'print').length;
    await page.locator('.card', { hasText: 'garden.png' }).getByRole('button', { name: 'Print' }).click();
    await page.waitForTimeout(1500);
    const prints = readLog().filter((x) => x.action === 'print');
    assert(prints.length === before + 1 && prints.pop().bytes > 500, 'photo not printed');
  });

  await step('Print a PDF attachment opens it in its own program', async () => {
    await page.locator('.card', { hasText: 'menu.pdf' }).getByRole('button', { name: 'Print' }).click();
    await toast.filter({ hasText: 'Use Print in that window' }).waitFor();
    assert(lastLog('openPath').filename === 'menu.pdf' && lastLog('openPath').forPrint, 'pdf not opened for printing');
  });

  await step('Remote pictures are hidden until she asks; links open in her browser', async () => {
    await openMsg('Your appointment reminder');
    await page.locator('.picbar').waitFor();
    const before = await page.locator('iframe.bodyframe').getAttribute('srcdoc');
    assert(/img-src data: ;/.test(before), 'remote images not blocked');
    await shot('pictures-hidden');
    await page.getByRole('button', { name: 'Show pictures' }).click();
    await page.waitForFunction(() => /img-src data: https:/.test(document.querySelector('iframe.bodyframe').srcdoc));
    await page.frameLocator('iframe.bodyframe').getByText('Change my booking').click();
    await page.waitForTimeout(800);
    assert(lastLog('openExternal').url === 'https://citydental.example/manage', 'link did not go to the browser');
  });

  await step('Inline (embedded) pictures show', async () => {
    await openMsg('Photo of the month');
    const doc = await page.locator('iframe.bodyframe').getAttribute('srcdoc');
    assert(doc.includes('data:image/png;base64,') && !doc.includes('cid:rose1'), 'inline picture not embedded');
  });

  await step('Print an email', async () => {
    const before = readLog().filter((x) => x.action === 'print').length;
    await toolbar('Print').click();
    await page.waitForTimeout(1500);
    assert(readLog().filter((x) => x.action === 'print' && x.label === 'message').length >= 1 && readLog().filter((x) => x.action === 'print').length === before + 1, 'email not printed');
  });

  await step('Mark unread keeps it bold and raises the count', async () => {
    await openMsg('Photo of the month');
    await toolbar('Mark unread').click();
    await toast.filter({ hasText: 'Marked as unread' }).waitFor();
    await page.locator('#list .row.unread', { hasText: 'Photo of the month' }).waitFor();
    // Unread now: Christmas plans + this one (the dental email was opened earlier).
    await page.locator('#folders .f.sel .n', { hasText: '2' }).waitFor();
  });

  await step('Search finds emails in every folder', async () => {
    await page.locator('#q').fill('dentist');
    await page.locator('#q').press('Enter');
    await row('Your appointment reminder').waitFor();
    await row('Lift to the dentist?').waitFor();
    await page.getByText('Searching all your email').waitFor();
    await openMsg('Lift to the dentist?');
    await page.getByText('In folder: Family').waitFor();
    await page.frameLocator('iframe.bodyframe').getByText('Happy to drive you').waitFor();
    assert(await page.locator('#list mark').count() >= 2, 'search words not highlighted');
    await shot('search');
    await page.getByRole('button', { name: /Back to Inbox/ }).click();
    await row('Christmas plans').waitFor();
  });

  await step('Settings (Ctrl+Shift+S): choose people, rename, hide a folder', async () => {
    await page.keyboard.press('Control+Shift+S');
    await page.getByText('Settings for Louis').waitFor();
    await page.locator('.prow', { hasText: 'sue@example.com' }).getByRole('button', { name: 'Add' }).click();
    await page.locator('.prow', { hasText: 'louis@example.com' }).getByRole('button', { name: 'Add' }).click();
    await page.locator('input[aria-label="Name for sue@example.com"]').fill('Sue');
    await page.locator('label.check', { hasText: 'Deleted Items' }).locator('input').check();
    await shot('settings');
    await page.getByRole('button', { name: 'Save' }).first().click();
    await toast.filter({ hasText: 'Settings saved' }).waitFor();
    await page.getByRole('button', { name: /Back to emails/ }).click();
    await page.locator('.person', { hasText: 'Sue' }).waitFor();
    assert(await folder('Deleted Items').count() === 0, 'hidden folder still shown');
    await page.locator('#folders .f.sub', { hasText: 'Grandkids' }).waitFor();
  });

  await step('"Who is it from?" shows every email from that person', async () => {
    await page.locator('.person', { hasText: 'Sue' }).click();
    await row('Photos from the weekend').waitFor();
    await row('Grandkids at the beach').waitFor();
    assert(await page.locator('#list .row').count() === 2, 'wrong number of emails from Sue');
    await shot('person');
    await page.getByRole('button', { name: /Back to Inbox/ }).click();
  });

  await step('New email: name suggestions, attach a photo, send', async () => {
    const photo = path.join(OUT, 'holiday.png');
    fs.writeFileSync(photo, PNG);
    fs.writeFileSync(PICK, photo);
    await toolbar('New email').click();
    await page.locator('#c-to').type('Su');
    await page.locator('.dd .opt', { hasText: 'Susan Brown' }).waitFor();
    await page.locator('.dd .opt', { hasText: 'Sue Matthews' }).waitFor();
    await shot('write-suggestions');
    await page.locator('.dd .opt', { hasText: 'Sue Matthews' }).click();
    await page.locator('#c-subject').fill('Holiday photo é');
    await page.locator('#c-text').fill('Hi Sue,\nHere is the photo.\nLove, Mum');
    await page.getByRole('button', { name: /Add a photo or file/ }).click();
    await page.locator('#c-atts .card', { hasText: 'holiday.png' }).waitFor();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor();
    const m = sentMessages().pop();
    assert(/sue@example\.com/.test(hv(m, 'To')) && hv(m, 'Subject') === 'Holiday photo é', 'wrong To or Subject');
    assert(m.payload.parts[1].filename === 'holiday.png' && m.payload.parts[1].data.equals(PNG), 'attachment wrong');
    assert(/Here is the photo/.test(m.payload.parts[0].data.toString()), 'body wrong');
  });

  await step('Sending with nobody in To explains what to do', async () => {
    await toolbar('New email').click();
    await page.locator('#c-to').fill('sue');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page.getByText('isn\u2019t a full email address').waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByText('Stop writing this email?').waitFor();
    await page.getByRole('button', { name: 'Throw it away' }).click();
  });

  await step('Reply keeps the conversation together (thread + headers)', async () => {
    await openMsg('Christmas plans');
    await toolbar('Reply').click();
    await page.locator('#c-chips .chip', { hasText: 'Louis' }).waitFor();
    assert(await page.locator('#c-subject').inputValue() === 'Re: Christmas plans', 'reply subject');
    await page.locator('#c-text').press('Control+Home');
    await page.locator('#c-text').type('Lunchtime is perfect. ');
    await shot('reply');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor();
    const orig = mock.state.messages.find((x) => hv(x, 'Subject') === 'Christmas plans');
    const m = sentMessages().pop();
    assert(hv(m, 'In-Reply-To') === hv(orig, 'Message-ID'), 'In-Reply-To missing');
    assert(m.threadId === orig.threadId, 'not in the same thread');
    assert(/^Lunchtime is perfect/.test(m.payload.data.toString()) && /> Hi Mum/.test(m.payload.data.toString()), 'reply body/quote wrong');
  });

  await step('Forward carries the attachments to a typed address', async () => {
    await openMsg('Photos from the weekend');
    await toolbar('Forward').click();
    await page.locator('#c-to').type('friend@example.org');
    await page.locator('#c-to').press('Enter');
    await page.locator('#c-chips .chip', { hasText: 'friend@example.org' }).waitFor();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor();
    const m = sentMessages().pop();
    assert(hv(m, 'Subject') === 'Fwd: Photos from the weekend', 'forward subject');
    assert(m.payload.parts.slice(1).map((p) => p.filename).join(',') === 'garden.png,menu.pdf,free-game.exe', `forwarded attachments wrong: ${JSON.stringify((m.payload.parts || []).map((p) => [p.mimeType, p.filename, p.data && p.data.length]))}`);
  });

  await step('Save for later, then finish and send from Drafts', async () => {
    await toolbar('New email').click();
    await page.locator('#c-to').type('Tom');
    await page.locator('.dd .opt', { hasText: 'tom@example.com' }).click();
    await page.locator('#c-subject').fill('Saturday');
    await page.locator('#c-text').fill('Thanks Tom');
    await page.getByRole('button', { name: 'Save for later' }).click();
    await toast.filter({ hasText: 'Saved in Drafts' }).waitFor();
    await folder('Drafts').click();
    await row('Saturday').click();
    await page.getByText('Finish your email').waitFor();
    assert(await page.locator('#c-text').inputValue() === 'Thanks Tom', 'draft text lost');
    await page.locator('#c-text').fill('Thanks Tom, see you Saturday.');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await toast.filter({ hasText: 'Email sent' }).waitFor();
    assert(mock.state.log.some((x) => x.fromDraft), 'not sent as the draft');
    const m = mock.state.messages.find((x) => hv(x, 'Subject') === 'Saturday');
    assert(m.labelIds.includes('SENT') && /see you Saturday/.test(m.payload.data.toString()), 'edited draft not sent');
  });

  await step('Throw away a draft', async () => {
    await folder('Drafts').click();
    await row('Half-written note').click();
    await page.getByRole('button', { name: /Throw away/ }).click();
    await page.getByText('Throw away this draft?').waitFor();
    await page.getByRole('button', { name: 'Yes, throw it away' }).click();
    await toast.filter({ hasText: 'Draft thrown away' }).waitFor();
    assert(!mock.state.drafts.some((d) => d.id === 'r-draft1'), 'draft still there');
  });

  await step('Move to folder, then put it back', async () => {
    await folder('Inbox').click();
    await openMsg('Re: Lawnmower');
    await toolbar('Move to folder').click();
    await shot('move-dialog');
    await page.locator('.dialog .btn', { hasText: 'Family' }).first().click();
    await toast.filter({ hasText: 'Moved to Family' }).waitFor();
    const m = mock.state.messages.find((x) => hv(x, 'Subject') === 'Re: Lawnmower');
    assert(m.labelIds.includes(ids.family) && !m.labelIds.includes('INBOX'), 'labels after move wrong');
    assert(await row('Re: Lawnmower').count() === 0, 'still listed in Inbox');
    await toast.getByRole('button', { name: /Put it back/ }).click();
    await row('Re: Lawnmower').waitFor();
    assert(m.labelIds.includes('INBOX') && !m.labelIds.includes(ids.family), 'undo move failed');
  });

  await step('Delete asks first, then can be put back', async () => {
    await openMsg('Christmas plans');
    await toolbar('Delete').click();
    await page.getByText('Delete this email?').waitFor();
    await shot('delete-confirm');
    await page.getByRole('button', { name: 'No, keep it' }).click();
    const m = mock.state.messages.find((x) => hv(x, 'Subject') === 'Christmas plans');
    assert(!m.labelIds.includes('TRASH'), 'deleted without asking');
    await toolbar('Delete').click();
    await page.getByRole('button', { name: 'Yes, delete it' }).click();
    await toast.filter({ hasText: 'moved to Deleted' }).waitFor();
    await shot('deleted-toast');
    assert(m.labelIds.includes('TRASH'), 'not trashed');
    await toast.getByRole('button', { name: /Put it back/ }).click();
    await row('Christmas plans').waitFor();
    assert(!m.labelIds.includes('TRASH'), 'not restored');
  });

  await step('Rescue from the Deleted folder', async () => {
    await openMsg('Christmas plans');
    await toolbar('Delete').click();
    await page.getByRole('button', { name: 'Yes, delete it' }).click();
    await folder('Deleted').click();
    await openMsg('Christmas plans');
    await page.locator('#right').getByRole('button', { name: /Put it back/ }).click();
    await toast.filter({ hasText: 'Put back' }).waitFor();
    await folder('Inbox').click();
    await row('Christmas plans').waitFor();
  });

  await step('Show more emails loads older mail', async () => {
    const before = await page.locator('#list .row').count();
    await page.getByRole('button', { name: 'Show more emails' }).click();
    await row('Street newsletter 29').waitFor();
    assert(await page.locator('#list .row').count() > before, 'no more rows');
  });

  await step('Too-big attachments are caught before sending', async () => {
    const big = path.join(OUT, 'big-video.mp4');
    fs.writeFileSync(big, Buffer.alloc(26 * 1024 * 1024));
    fs.writeFileSync(PICK, big);
    await toolbar('New email').click();
    await page.getByRole('button', { name: /Add a photo or file/ }).click();
    await page.getByText('too big to send').waitFor();
    await page.getByRole('button', { name: 'Remove' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Throw it away' }).click();
  });

  await step('Expired access token is refreshed silently', async () => {
    await fetch(`${base}/__expire`);
    await folder('Sent').click();
    await row('Holiday photo').waitFor();
    assert(mock.state.log.some((x) => x.refreshed), 'no refresh happened');
  });

  await step('Offline shows a calm banner and recovers', async () => {
    await new Promise((r) => mock.server.close(r));
    mock.server.closeAllConnections && mock.server.closeAllConnections();
    await folder('Inbox').click();
    await page.getByText('You are not connected to the internet').waitFor({ timeout: 15000 });
    await shot('offline');
    await new Promise((r) => mock.server.listen(port, '127.0.0.1', r));
    await page.getByRole('button', { name: 'Try again' }).click();
    await row('Christmas plans').waitFor();
    assert(await page.getByText('You are not connected').count() === 0, 'banner stayed');
  });

  await step('If Google signs her out, she sees one friendly screen and can sign in again', async () => {
    await fetch(`${base}/__revoke`);
    await folder('Sent').click();
    await page.getByText('Welcome to My Email').waitFor({ timeout: 15000 });
    // She leaves Google's Gmail box unticked: the app says so plainly and stays signed out.
    await fetch(`${base}/__scope?s=${encodeURIComponent('openid email')}`);
    await page.getByRole('button', { name: 'Sign in with Google' }).click();
    await page.getByText('tick the box about reading and sending your Gmail').waitFor({ timeout: 15000 });
    await shot('signin-no-permission');
    // An update can still arrive while she is on this screen.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('update-ready', '1.0.9'));
    await page.getByText('A new version of My Email is ready').waitFor();
    await page.getByRole('button', { name: 'Later' }).click();
    await fetch(`${base}/__scope`);
    await page.getByRole('button', { name: 'Sign in with Google' }).click();
    await page.locator('#list .row').first().waitFor({ timeout: 15000 });
  });

  await step('Update banner: Install now / Later', async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('update-ready', '1.0.1'));
    await page.getByText('A new version of My Email is ready').waitFor();
    await shot('update-banner');
    await page.getByRole('button', { name: 'Later' }).click();
    assert(await page.getByText('A new version of My Email is ready').count() === 0, 'banner stayed');
  });

  await step('No errors were logged by the app', async () => {
    const errs = readLog().filter((x) => x.action === 'error' && !['OFFLINE', 'SIGNED_OUT', 'NOT_SAFE', 'NO_GMAIL_PERMISSION'].includes(x.code));
    assert(!errs.length, JSON.stringify(errs).slice(0, 400));
  });

  await app.close();
  mock.server.close();
  const report = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `\n      ${r.error}`}`).join('\n');
  fs.writeFileSync(path.join(OUT, 'report.txt'), report);
  console.log(report);
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
