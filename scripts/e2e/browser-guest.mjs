#!/usr/bin/env node
// e2e: the guest keeps its disk across a reload and reaches the internet through Wisp.
import { BOOT_BUDGET_MS, check, launchApp, report } from './harness.mjs';

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

/** Run one scenario; on failure report what the terminal showed. */
async function attempt(name, scenario) {
  try {
    await scenario();
    check(name, true);
  } catch (error) {
    const screen = JSON.stringify((await app.screen()).slice(-320));
    check(name, false, `${error.message}; screen ${screen}`);
  }
}

try {
  await app.waitForState('ready');

  await attempt('the guest runs shell commands', async () => {
    await app.type('echo file-written > ~/keep.txt; test -f ~/keep.txt && echo exists\n');
    await app.waitForScreen('exists', BOOT_BUDGET_MS);
  });

  await attempt('the guest disk persists across a reload', async () => {
    await app.type('sync; echo flushed\n');
    await app.waitForScreen('flushed', BOOT_BUDGET_MS);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await app.reload();
    await app.waitForState('ready', 20_000);
    await app.type('cat ~/keep.txt\n');
    await app.waitForScreen('file-written');
  });

  await attempt('the host directory is mounted in the guest', async () => {
    await app.type('echo host-ok > /mnt/host/probe.txt; cat /mnt/host/probe.txt; echo host-done\n');
    await app.waitForScreen('host-ok', BOOT_BUDGET_MS);
  });

  await attempt('the guest reaches the internet over Wisp', async () => {
    await app.type('wget -q -O /dev/null https://api.github.com/ && echo net-ok\n');
    await app.waitForScreen('net-ok', 20_000);
  });

  await attempt('the guest resolves names to real addresses', async () => {
    // Answers / placeholders, so only the lookup's output can spell the needle:
    // the typed command contains `dns=$(…)`, never `dns=1/0`.
    await app.type(
      'nslookup api.github.com >/tmp/dns 2>&1; printf "dns=%s/%s\\n" "$(grep -c \'^Address: *[0-9][0-9.]*$\' /tmp/dns)" "$(grep -c \'198\\.18\\.\' /tmp/dns)"\n',
    );
    await app.waitForScreen('dns=1/0', 20_000);
  });

  await attempt('local commands never reach the guest', async () => {
    await app.type('#bogus\n');
    await app.waitForScreen("unknown local command 'bogus'", BOOT_BUDGET_MS);
    await app.type('#help\n');
    await app.waitForScreen('#reload', BOOT_BUDGET_MS);
    await app.type('#tts local command spoken\n');
    await app.type('echo guest-still-alive\n');
    await app.waitForScreen('guest-still-alive', BOOT_BUDGET_MS);
  });

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();
