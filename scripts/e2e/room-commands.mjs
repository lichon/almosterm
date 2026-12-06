#!/usr/bin/env node
// e2e: a room message whose text starts with `#` is typed into the guest and run
// as a shell command. Without a Supabase project the socket itself is out of
// scope (as in local-config.mjs): the bridge is driven with the room messages
// `RoomSession` would hand the page, and the bytes it produces are replayed into
// the real guest to prove they run.
import { BOOT_BUDGET_MS, check, launchApp, report } from './harness.mjs';

const app = await launchApp().catch((error) => {
  check(error.message, false);
  report();
  process.exit(1);
});

try {
  await app.waitForState('ready');
  check('boots to a shell', true);

  const raw = await app.evaluate(`(async () => {
    const { roomCommand, runRoomCommand } = await import('/src/room/commands.ts');
    const message = (text, sender = 'bark') => ({ room: 'alerts', id: sender + text, sender, title: sender, text });

    const out = {};
    const own = 'almosterm';

    // What counts as a command
    out.plain = roomCommand(message('hello room'));
    out.hash = roomCommand(message('#ls -la /etc'));
    out.padded = roomCommand(message('  #echo hi  '));
    out.multiline = roomCommand(message('#df -h\\nand then some'));
    out.empty = roomCommand(message('#'));
    out.own = roomCommand(message('#ls', own));
    out.ownHash = roomCommand(message('#c #reload', own));

    // What gets typed into the guest
    const typed = [];
    out.ran = runRoomCommand(message('#ls -la'), (data) => typed.push(data));
    out.typed = typed;

    const chatter = [];
    out.skipped = runRoomCommand(message('just talking'), (data) => chatter.push(data));
    out.chatterTyped = chatter;

    const back = [];
    out.loop = runRoomCommand(message('#echo looped', own), (data) => back.push(data));
    out.loopTyped = back;

    return JSON.stringify(out);
  })()`);
  const out = JSON.parse(raw);
  const joined = (value) => JSON.stringify(value);

  check('a message without a # is only shown', out.plain === null, joined(out.plain));
  check('a message starting with # is a guest command', out.hash === 'ls -la /etc', joined(out.hash));
  check('the # marker is stripped, whitespace is not part of it', out.padded === 'echo hi', joined(out.padded));
  check('only the first line of a frame runs', out.multiline === 'df -h', joined(out.multiline));
  check('a bare # is not a command', out.empty === null, joined(out.empty));
  check(
    'our own broadcast never types itself into the guest',
    out.own === null && out.ownHash === null && out.loop === false && out.loopTyped.length === 0,
    `${joined(out.own)} / ${joined(out.loopTyped)}`,
  );
  check(
    'the command is sent to the guest with the line cleared and Enter',
    out.ran === true && joined(out.typed) === joined(['\x15ls -la\r']),
    joined(out.typed),
  );
  check(
    'a message that is not a command types nothing',
    out.skipped === false && out.chatterTyped.length === 0,
    joined(out.chatterTyped),
  );

  // The same bytes, as keystrokes: Ctrl+U then the command, run by the real guest.
  await app.type('half typed');
  await app.pressKey('u', 'KeyU', 2);
  await app.type('echo room-command-$((1+1))\n');
  await app.waitForScreen('room-command-2', BOOT_BUDGET_MS);
  check('the guest runs the line the bridge types', true);

  check('no page errors', app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 300));
} finally {
  await app.close();
}

report();
