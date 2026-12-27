// Windows only: proves the in-app update works. Install an older release first, then run this.
// It starts the installed app, waits for it to download the newer release from GitHub,
// presses "Install now" the way Mum would, and checks the installed version changed.
'use strict';
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const { _electron: electron } = require('playwright-core');

const exe = path.join(process.env.LOCALAPPDATA, 'Programs', 'my-email', 'My Email.exe');
const version = () => execSync(`powershell -NoProfile -Command "(Get-Item '${exe}').VersionInfo.ProductVersion"`).toString().trim();
const LOG = path.resolve('update-log.jsonl');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const before = version();
  console.log('installed before:', before);
  fs.rmSync(LOG, { force: true });
  const app = await electron.launch({ executablePath: exe, env: { ...process.env, MYEMAIL_TEST_LOG: LOG } });
  const page = await app.firstWindow();
  await page.getByText('A new version of My Email is ready').waitFor({ timeout: 180000 })
    .catch((e) => { console.error('No update banner. App log:', fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '(none)'); throw e; });
  await page.screenshot({ path: 'update-banner.png' });
  console.log(fs.readFileSync(LOG, 'utf8'));
  await page.getByRole('button', { name: 'Install now' }).click();
  await app.waitForEvent('close', { timeout: 60000 }).catch(() => {});
  for (let i = 0; i < 30 && version() === before; i += 1) await sleep(5000);
  const after = version();
  console.log('installed after:', after);
  if (after === before) { console.error('UPDATE FAILED: version unchanged'); process.exit(1); }
  console.log('UPDATE OK');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
