#!/usr/bin/env node
// e2e: `#config` shows, sets, persists and clears the Supabase room settings,
// and the status bar reflects the room. No Supabase project is needed: with the
// url and key unset the room stays off.
import { BOOT_BUDGET_MS, check, launchApp, report } from './harness.mjs';

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

const statusBar = () => app.evaluate(`document.querySelector('.status-bar')?.textContent ?? ''`);
const stored = () => app.evaluate(`localStorage.getItem('almosterm.room')`);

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

  await app.type('#config\n');
  await app.waitForScreen('supabase-url', BOOT_BUDGET_MS);
  const listing = await app.screen();
  check(
    '#config lists every setting',
    ['supabase-url', 'supabase-key', 'supabase-room', 'tts', 'toast', 'room'].every((field) =>
      listing.includes(field),
    ),
    listing.split('\n').filter(Boolean).slice(-6).join(' | ').slice(0, 200),
  );

  const saved = await stored();
  check(
    'the room, its speech flag and its toast flag are persisted',
    (saved?.includes('alerts') && saved?.includes('"tts":true') && saved?.includes('"toast":false')) ??
      false,
    String(saved).slice(0, 120),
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

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();
