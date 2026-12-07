#!/usr/bin/env node
// e2e: the local `#` editor erases CJK and emoji whole — one backspace must
// clear a full wide glyph (two columns) and a whole surrogate pair, never a
// dangling half.
import { check, launchApp, report, sleep } from './harness.mjs';

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

try {
  await app.waitForState('ready');
  const bksp = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await app.pressKey('Backspace', 'Backspace', 0, 8);
      await sleep(150);
    }
  };
  const lastLine = async (needle) =>
    (await app.screen()).split('\n').filter((l) => l.includes(needle)).pop();

  // One backspace over a CJK glyph leaves the one before it.
  await app.type('#tts 你好');
  await sleep(200);
  await bksp();
  await sleep(200);
  let line = await lastLine('#tts 你');
  check('local: backspace over CJK leaves the prior glyph', line?.includes('#tts 你') && !line?.includes('好'), JSON.stringify(line));

  // The buffer follows the screen: run it and the speech target is just 你.
  // (No error either way; the point is the line still executes.)
  await app.pressKey('Enter', 'Enter', 0, 13);
  await sleep(300);

  // Two backspaces remove both CJK glyphs.
  await app.type('#tts 你好');
  await sleep(200);
  await bksp(2);
  await sleep(200);
  line = await lastLine('#tts');
  check('local: two backspaces remove both CJK glyphs', line?.includes('#tts') && !line?.includes('你') && !line?.includes('好'), JSON.stringify(line));
  await app.pressKey('Enter', 'Enter', 0, 13);
  await sleep(300);

  // Emoji is a surrogate pair: it must go whole, leaving no dangling half.
  await app.type('#tts \u{1F600}');
  await sleep(200);
  await bksp();
  await sleep(200);
  line = await lastLine('#tts');
  check('local: backspace removes an emoji whole', !line?.includes('\u{1F600}') && !/[\uD800-\uDFFF]/.test(line ?? ''), JSON.stringify(line));
  await app.pressKey('Enter', 'Enter', 0, 13);
  await sleep(300);

  // The guest still sees nothing of these local lines.
  await app.type('echo guest-alive\n');
  await sleep(800);
  check('guest unaffected by local lines', (await app.screen()).includes('guest-alive'));

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();