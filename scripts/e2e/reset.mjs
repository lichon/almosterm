#!/usr/bin/env node
// e2e: `#reset` wipes the persisted guest disk (after a confirmation) and boots
// a fresh system; the status bar no longer carries Reboot / Reset disk buttons.
import { BOOT_BUDGET_MS, check, launchApp, report, sleep, waitFor } from './harness.mjs';

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

try {
  await app.waitForState('ready');

  const buttons = await app.evaluate("document.querySelectorAll('.status-bar button').length");
  check('the status bar has no reboot/reset buttons', buttons === 0, `${buttons} buttons`);

  await app.type('#help\n');
  const help = await app.waitForScreen('#reset', BOOT_BUDGET_MS);
  check('#help lists #reset', Boolean(help));

  // Put a file on the persisted disk, then let the guest flush it.
  await app.type('echo reset-probe > ~/keep.txt; sync; echo written\n');
  await app.waitForScreen('written', BOOT_BUDGET_MS);
  await sleep(2000);

  // Accept the confirmation the command asks for.
  await app.evaluate('window.confirm = () => true');
  const before = await app.evaluate('performance.timeOrigin');
  await app.type('#reset\n');

  const reloaded = await waitFor(
    'reset asks the page to reload',
    async () => {
      const now = await app.evaluate('performance.timeOrigin').catch(() => undefined);
      return now !== undefined && now !== before ? now : null;
    },
    20_000,
  ).catch(() => null);
  check('#reset wipes the disk and reboots', Boolean(reloaded));

  await app.waitForState('ready', 20_000);
  await app.type('test -f ~/keep.txt && echo still-there || echo fresh\n');
  const fresh = await app.waitForScreen('fresh', BOOT_BUDGET_MS).catch(() => null);
  check('a file from before the reset is gone', Boolean(fresh));

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();