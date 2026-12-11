#!/usr/bin/env node
// e2e: `#config` shows, sets, persists and clears the Supabase room settings,
// and the status bar reflects the room. No Supabase project is needed: with the
// url and key unset the room stays off.
import { BOOT_BUDGET_MS, check, launchApp, report, sleep } from './harness.mjs';

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

const statusBar = () => app.evaluate(`document.querySelector('.status-bar')?.textContent ?? ''`);
const stored = () => app.evaluate(`localStorage.getItem('almosterm.room')`);
const storedVm = () => app.evaluate(`localStorage.getItem('almosterm.vm')`);

/** `#reload` replaces the document; wait for the new one, not the old one's answer. */
async function reloaded(before) {
  for (let i = 0; i < 100; i++) {
    const origin = await app.evaluate('performance.timeOrigin').catch(() => undefined);
    if (origin && origin !== before) return;
    await sleep(100);
  }
  throw new Error('the page did not reload');
}

try {
  await app.waitForState('ready');
  check('boots to a shell', true);

  await app.type('#config supabase-room alerts\n');
  await app.waitForScreen('supabase-room = alerts', BOOT_BUDGET_MS);
  check('#config sets a room', true);

  const status = await statusBar();
  check('the status bar shows the room', /room:\s*alerts \(off\)/.test(status), status.slice(0, 160));

  await app.type('#config tts on\n');
  await app.waitForScreen('tts = on', BOOT_BUDGET_MS);
  check('#config turns room speech on', true);

  await app.type('#config tts maybe\n');
  await app.waitForScreen('tts takes on or off', BOOT_BUDGET_MS);
  check('#config replays a bad value instead of storing it', true);

  await app.type('#config toast off\n');
  await app.waitForScreen('toast = off', BOOT_BUDGET_MS);
  check('#config turns the message toast off', true);

  await app.type('#config tts-speed\n');
  await app.waitForScreen('tts-speed = 2', BOOT_BUDGET_MS);
  check('#config shows the default speech rate', true);

  await app.type('#config tts-speed 3.5\n');
  await app.waitForScreen('tts-speed = 3.5', BOOT_BUDGET_MS);
  check('#config sets the speech rate', true);

  await app.type('#config tts-speed fast\n');
  await app.waitForScreen('tts-speed takes 0.1 to 10', BOOT_BUDGET_MS);
  check('#config rejects a non-numeric speech rate', true);

  await app.type('#config tts-speed default\n');
  await app.waitForScreen('tts-speed = 2', BOOT_BUDGET_MS);
  check('#config resets the speech rate to the default', true);

  await app.type('#config cpus 2\n');
  await app.waitForScreen('cpus = 2 · #reload to apply', BOOT_BUDGET_MS);
  check('#config sizes the guest and asks for a reload', true);

  await app.type('#config cpus 99\n');
  await app.waitForScreen('cpus takes 1 to 16', BOOT_BUDGET_MS);
  check('#config rejects an impossible CPU count', true);

  await app.type('#config mem 512m\n');
  await app.waitForScreen('mem = 512 MiB · #reload to apply', BOOT_BUDGET_MS);
  check('#config stores memory as MiB', true);

  await app.type('#config wisp nope\n');
  await app.waitForScreen('wisp takes ws://, wss://, http:// or https://', BOOT_BUDGET_MS);
  check('#config rejects an endpoint that is not a Wisp server', true);

  await app.type('#config wisp http://a.example/wisp,https://b.example/\n');
  await app.waitForScreen('wisp = ws://a.example/wisp,wss://b.example/', BOOT_BUDGET_MS);
  check('#config takes http(s) endpoints with their path as ws(s)', true);

  const savedWisp = await storedVm();
  check(
    'a web URL endpoint is persisted as its ws(s) form',
    savedWisp?.includes('"wisp":"ws://a.example/wisp,wss://b.example/"') ?? false,
    String(savedWisp).slice(0, 120),
  );

  await app.type('#config wisp default\n');
  await app.waitForScreen('(default) · #reload to apply', BOOT_BUDGET_MS);
  check('#config default restores the build Wisp servers', true);

  await app.type('#config\n');
  await app.waitForScreen('supabase-url', BOOT_BUDGET_MS);
  const listing = await app.screen();
  check(
    '#config lists every setting',
    [
      'wisp',
      'cpus',
      'mem',
      'supabase-url',
      'supabase-key',
      'supabase-room',
      'tts',
      'tts-speed',
      'toast',
      'room',
    ].every((field) => listing.includes(field)),
    listing.split('\n').filter(Boolean).slice(-9).join(' | ').slice(0, 240),
  );

  const saved = await stored();
  check(
    'the room, its speech flag, rate and toast flag are persisted',
    (saved?.includes('alerts') &&
      saved?.includes('"tts":true') &&
      saved?.includes('"ttsSpeed":2') &&
      saved?.includes('"toast":false')) ??
      false,
    String(saved).slice(0, 120),
  );
  const savedVm = await storedVm();
  check(
    'the machine settings are persisted',
    (savedVm?.includes('"cpus":"2"') && savedVm?.includes('"mem":"512"') && savedVm?.includes('"wisp":""')) ??
      false,
    String(savedVm).slice(0, 120),
  );

  const before = await app.evaluate('performance.timeOrigin');
  await app.type('#reload\n');
  await reloaded(before);
  await app.waitForState('ready');
  const rebooted = await statusBar();
  check(
    'the guest boots with the configured CPUs and memory',
    /cpus:2(?!\d)/.test(rebooted) && rebooted.includes('mem:512 MiB'),
    rebooted.slice(0, 160),
  );

  await app.type('#c\n');
  await app.waitForScreen('usage: #c <text>', BOOT_BUDGET_MS);
  await app.type('#c hello room\n');
  await app.waitForScreen('no room joined', BOOT_BUDGET_MS);
  check('#c explains why it cannot send', true);

  await app.type('#config supabase-room default\n');
  await app.waitForScreen('supabase-room = (unset)', BOOT_BUDGET_MS);
  check('#config default clears a room', true);
  check('the status bar drops the room', !/room:/.test(await statusBar()));

  await app.type('#config cpus default\n');
  await app.waitForScreen('(default) · #reload to apply', BOOT_BUDGET_MS);
  check('#config default restores the build CPUs', true);

  // The browser tools live in the extension's offscreen host, not here.
  await app.type('#mcp tools\n');
  await app.waitForScreen('ship with the Chrome extension', BOOT_BUDGET_MS);
  check('#mcp says where the browser tools live', true);

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();
