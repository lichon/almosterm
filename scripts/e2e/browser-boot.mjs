#!/usr/bin/env node
// e2e: the app boots Alpine in a real browser, the shell answers, and it powers off.
import { BOOT_BUDGET_MS, check, launchApp, report } from './harness.mjs';

const asked = new URLSearchParams(process.env.E2E_QUERY ?? '');
const expectedCpus = Number(asked.get('cpus') ?? 4);

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

try {
  // The UI flips <html data-guest> to "ready" once the shell is on a pty.
  await app.waitForState('ready');
  check('boots Alpine to a shell', true, `${await app.evaluate('Math.round(performance.now())')} ms to ready`);

  const screen = await app.screen();
  check('shell output reaches the terminal', screen.trim().length > 0, JSON.stringify(screen.slice(0, 80)));

  // The guest runs on the CPUs the app asked for (the status bar polls stats()).
  const status = await app.evaluate(`(async () => {
    for (let i = 0; i < 60; i++) {
      const text = document.querySelector('.status-bar')?.textContent ?? '';
      if (/cpus:\d/.test(text)) return text;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return document.querySelector('.status-bar')?.textContent ?? '';
  })()`);
  check(
    `guest runs on ${expectedCpus} CPUs`,
    status.includes(`cpus:${expectedCpus}`),
    status.match(/cpus:\d+/)?.[0] ?? status.slice(0, 80),
  );
  const mem = status.match(/mem:([^A-Za-z]*[A-Za-z]+)/)?.[1]?.trim();
  check('guest memory is reported', Boolean(mem), mem ?? status.slice(0, 80));

  // Keystrokes reach the guest, and its exit reaches the UI.
  await app.type('poweroff\n');
  try {
    await app.waitForState('off', BOOT_BUDGET_MS);
    check('keystrokes run in the guest and its exit is reported', true);
  } catch (error) {
    check('keystrokes run in the guest and its exit is reported', false, await app.screen());
  }

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();
