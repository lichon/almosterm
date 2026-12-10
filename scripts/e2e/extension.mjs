#!/usr/bin/env node
// e2e: the built MV3 extension loads in Chrome, its side-panel page boots
// Alpine offline and runs commands. Chrome 137+ refuses --load-extension, so
// the extension is loaded with the Extensions.loadUnpacked CDP command.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BOOT_BUDGET_MS, check, chromePath, report, sleep, waitFor } from './harness.mjs';

const PORT = 9444;
const WIDTH = 380;
const HEIGHT = 800;
const extension = resolve('dist-extension');

if (!existsSync(join(extension, 'manifest.json'))) {
  console.log('dist-extension/ is missing: run `npm run build:extension` first');
  process.exit(1);
}

const chrome = chromePath();
if (!chrome) {
  console.log('no Chrome found (set CHROME_PATH)');
  process.exit(1);
}

const profile = await mkdtemp(join(tmpdir(), 'almosterm-extension-e2e-'));
const browser = spawn(
  chrome,
  [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-allow-origins=*',
    // Chrome 137+ brands block --load-extension; this allows the CDP command.
    '--enable-unsafe-extension-debugging',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const stop = async () => {
  browser.kill();
  await sleep(300);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
};

/** A tiny CDP client: request/response plus event subscriptions. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error(`cannot connect to ${url}`));
  });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    for (const listener of listeners) listener(message);
  };
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (message) =>
          message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result),
        );
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    onMessage(listener) {
      listeners.add(listener);
    },
    close() {
      socket.close();
    },
  };
}

let page;
try {
  await waitFor(
    'chrome devtools',
    async () => (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok,
    20_000,
  );
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const browserCdp = await connect(version.webSocketDebuggerUrl);

  const { id } = await browserCdp.send('Extensions.loadUnpacked', { path: extension });
  check('the extension loads unpacked', Boolean(id), id);

  const panelUrl = `chrome-extension://${id}/sidepanel.html`;
  const target = await (
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(panelUrl)}`, { method: 'PUT' })
  ).json();
  page = await connect(target.webSocketDebuggerUrl);

  const pageErrors = [];
  const watchErrors = (connection) => {
    connection.onMessage((message) => {
      if (message.method === 'Runtime.exceptionThrown') {
        pageErrors.push(
          message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text,
        );
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        pageErrors.push(message.params.args.map((arg) => arg.description ?? arg.value).join(' '));
      }
    });
  };
  watchErrors(page);

  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const state = () => evaluate(`document.querySelector('[data-guest]')?.dataset.guest`);
  const screen = () =>
    evaluate(
      "Array.from(document.querySelectorAll('.xterm-rows > div'), (row) => row.textContent).join(String.fromCharCode(10))",
    );

  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });

  /** Type like a user: key events on xterm's textarea, Enter as a real key. */
  const type = async (text) => {
    await evaluate(`document.querySelector('.xterm-helper-textarea')?.focus()`);
    for (const char of text) {
      if (char === '\n') {
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
        await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
      } else {
        await page.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: char,
          text: char,
          unmodifiedText: char,
        });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
      }
    }
  };

  await waitFor(`guest state ready`, async () => (await state()) === 'ready', BOOT_BUDGET_MS);
  check('the side panel boots Alpine offline', true, `${await evaluate('Math.round(performance.now())')} ms`);

  const firstScreen = await screen();
  check('shell output reaches the terminal', firstScreen.trim().length > 0, JSON.stringify(firstScreen.slice(0, 80)));

  await type('uname -a\n');
  const uname = await waitFor(
    'uname -a output',
    async () => {
      const text = await screen();
      const line = text.split('\n').find((row) => row.includes('Linux') && row.includes('aarch64'));
      return line;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('keystrokes run in the guest', Boolean(uname), uname?.slice(0, 100));

  // A `#` line is handled by the page, not the guest.
  await type('#config cpus\n');
  const config = await waitFor(
    '#config answered by the page',
    async () => {
      const text = await screen();
      return text.includes('cpus') && text.includes('(default)') ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check(
    'local # commands work',
    Boolean(config),
    config?.split('\n').find((row) => row.includes('cpus') && row.includes('(default)')),
  );

  const status = await waitFor(
    'guest stats',
    async () => {
      const text = await evaluate(`document.querySelector('.status-bar')?.textContent ?? ''`);
      return /cpus:4/.test(text) ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('the guest runs on 4 CPUs', Boolean(status), status?.match(/cpus:\d+/)?.[0]);

  const behavior = await waitFor(
    'panel behavior',
    async () => {
      const value = await evaluate('chrome.sidePanel.getPanelBehavior()');
      return value?.openPanelOnActionClick ? value : null;
    },
    5000,
  ).catch(() => null);
  check('clicking the toolbar icon opens the side panel', Boolean(behavior));

  const layout = await evaluate(`({
    width: window.innerWidth,
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    terminal: document.querySelector('.xterm-screen')?.getBoundingClientRect().width ?? 0,
    statusHeight: document.querySelector('.status-bar')?.getBoundingClientRect().height ?? 0,
  })`);
  check(
    `the panel fits ${WIDTH}px without horizontal overflow`,
    !layout.overflow && layout.terminal > 0 && layout.statusHeight < 30,
    `width ${layout.width}, terminal ${Math.round(layout.terminal)}, status ${Math.round(layout.statusHeight)} (one row)`,
  );

  await mkdir('tmp', { recursive: true });
  const bootShot = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join('tmp', 'extension-panel-boot.png'), Buffer.from(bootShot.data, 'base64'));

  // The keyboard shortcut path: the command is registered, and the service
  // worker can ask the open panel to focus its terminal input.
  const swTarget = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find(
    (entry) => entry.type === 'service_worker' && entry.url.endsWith('/sw.js'),
  );
  check('the service worker is running', Boolean(swTarget?.webSocketDebuggerUrl));
  if (swTarget?.webSocketDebuggerUrl) {
    const sw = await connect(swTarget.webSocketDebuggerUrl);
    await sw.send('Runtime.enable');
    const commands = await sw.send('Runtime.evaluate', {
      expression: 'chrome.commands.getAll()',
      awaitPromise: true,
      returnByValue: true,
    });
    const focusCommand = commands.result.value?.find((entry) => entry.name === 'focus-guest');
    check(
      'the focus shortcut is registered',
      Boolean(focusCommand?.shortcut),
      `${focusCommand?.shortcut ?? 'unbound'} — ${focusCommand?.description ?? ''}`,
    );

    await evaluate(`document.activeElement?.blur(); 'blurred'`);
    const focusedReply = await sw.send('Runtime.evaluate', {
      expression: `chrome.runtime.sendMessage({ type: 'guest.focus' })`,
      awaitPromise: true,
      returnByValue: true,
    });
    check(
      'the service worker can ask the panel to focus',
      focusedReply.result.value?.ok === true,
      JSON.stringify(focusedReply.result.value),
    );
    const focused = await waitFor(
      'terminal focused',
      async () =>
        (await evaluate("document.activeElement?.classList.contains('xterm-helper-textarea')")) === true,
      3000,
    ).catch(() => null);
    check('the shortcut focuses the terminal input', Boolean(focused));

    // When Chrome will not focus the panel and the page cannot be captured
    // (chrome:// pages), the panel says how to focus it.
    await sw.send('Runtime.evaluate', {
      expression: `chrome.runtime.sendMessage({ type: 'guest.hint' })`,
      awaitPromise: true,
      returnByValue: true,
    });
    const hint = await waitFor(
      'the focus hint',
      async () => (await evaluate(`document.querySelector('.focus-hint')?.textContent ?? ''`)) || null,
      3000,
    ).catch(() => null);
    check('a panel that cannot be focused says to click it', Boolean(hint), hint ?? '');
    await evaluate(`document.querySelector('.focus-hint')?.remove(); 'cleaned'`);

    // The page-capture fallback feeds the guest through the offscreen host.
    await sw.send('Runtime.evaluate', {
      expression: `chrome.runtime.sendMessage({ type: 'guest.input', data: 'echo bridge-$((5+5))' + String.fromCharCode(13) }).catch(() => 'sent')`,
      awaitPromise: true,
      returnByValue: true,
    });
    const bridged = await waitFor(
      'the page bridge feeds the guest',
      async () => (await screen()).includes('bridge-10'),
      BOOT_BUDGET_MS,
    ).catch(() => null);
    check('page keystrokes reach the guest', Boolean(bridged));
    sw.close();
  }

  // The room belongs to the guest host, not to the panel: the host dials it, so
  // closing the panel leaves the room joined (and its speech running).
  const sockets = (connection) => {
    const urls = [];
    connection.onMessage((message) => {
      if (message.method === 'Network.webSocketCreated') urls.push(message.params.url);
    });
    return urls;
  };
  await page.send('Network.enable');
  const panelSockets = sockets(page);

  const hostTarget = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((entry) =>
    entry.url.endsWith('/offscreen.html'),
  );
  check('the offscreen host is a target of its own', Boolean(hostTarget?.webSocketDebuggerUrl));
  const host = hostTarget?.webSocketDebuggerUrl ? await connect(hostTarget.webSocketDebuggerUrl) : null;
  const hostSockets = host ? sockets(host) : [];
  if (host) await host.send('Network.enable');

  // The host is what speaks for a room: the API has to exist in that document.
  const speech = host
    ? await host.send('Runtime.evaluate', {
        expression: `(() => {
          if (!window.speechSynthesis) return 'none';
          const utterance = new SpeechSynthesisUtterance('almosterm');
          utterance.rate = 2;
          window.speechSynthesis.speak(utterance);
          return 'ok';
        })()`,
        returnByValue: true,
      })
    : null;
  check('the offscreen host can speak', speech?.result?.value === 'ok', speech?.result?.value);

  // A host that does not resolve: the socket is what is being watched, not the room.
  const roomLabel = (text) => text?.match(/room:\s*alerts \([a-z]+\)/)?.[0] ?? '';
  const roomText = async () => evaluate(`document.querySelector('.status-bar')?.textContent ?? ''`);
  await type('#config supabase-url https://room.invalid\n');
  await type('#config supabase-key e2e-anon-key\n');
  await type('#config supabase-room alerts\n');
  const reported = await waitFor(
    'the room state',
    async () => {
      const text = await roomText();
      return /room:\s*alerts \((connecting|error)\)/.test(text) ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('the panel shows the room state the host reports', Boolean(reported), roomLabel(reported));

  const dialed = () => hostSockets.some((url) => url.includes('room.invalid'));
  await waitFor('the host to dial the room', async () => dialed(), 5000).catch(() => null);
  check('the offscreen host owns the room socket', dialed(), hostSockets[0] ?? 'none');
  check('the panel opens no socket of its own', panelSockets.length === 0, panelSockets.join(', '));
  host?.close();

  // Closing the panel must only detach the view: the offscreen host keeps the
  // pty running, and a new panel reattaches to the same session.
  await type('echo before-$((1+1))\n');
  await waitFor('a marker before the close', async () => (await screen()).includes('before-2'), BOOT_BUDGET_MS);
  await type('(sleep 3; echo woke-$((3+3))) &\n');
  await sleep(300);
  await fetch(`http://127.0.0.1:${PORT}/json/close/${target.id}`);
  page.close();
  await sleep(300);

  const reopened = await (
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(panelUrl)}`, { method: 'PUT' })
  ).json();
  page = await connect(reopened.webSocketDebuggerUrl);
  watchErrors(page);
  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await waitFor('reopened panel ready', async () => (await state()) === 'ready', BOOT_BUDGET_MS);
  const restored = await waitFor(
    'the rebuilt screen',
    async () => (await screen()).includes('before-2'),
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('reattaching restores the session screen', Boolean(restored));

  const woke = await waitFor(
    'the background job output',
    async () => (await screen()).includes('woke-6'),
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('a background job kept running while the panel was closed', Boolean(woke));

  await type('echo after-$((2+2))\n');
  const after = await waitFor('input on the reattached guest', async () => (await screen()).includes('after-4'), BOOT_BUDGET_MS).catch(() => null);
  check('the reattached panel types into the same shell', Boolean(after));

  // The room was joined by the host, so the reopened panel is told where it stands.
  const roomBack = await waitFor(
    'the room after reattaching',
    async () => {
      const text = await evaluate(`document.querySelector('.status-bar')?.textContent ?? ''`);
      return /room:\s*alerts \((connecting|error|connected)\)/.test(text) ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('the room outlived the closed panel', Boolean(roomBack), roomLabel(roomBack));

  // #reload must stop the alive session and boot a fresh machine.
  const beforeReload = await evaluate('performance.timeOrigin');
  await type('#reload\n');
  await waitFor(
    'the page reloads after #reload',
    async () => {
      const now = await evaluate('performance.timeOrigin').catch(() => undefined);
      return now !== undefined && now !== beforeReload ? now : null;
    },
    20_000,
  );
  await waitFor('ready after the reload', async () => (await state()) === 'ready', 20_000);
  const freshScreen = await screen();
  check(
    '#reload starts a fresh guest',
    !freshScreen.includes('after-4'),
    JSON.stringify(freshScreen.slice(0, 80)),
  );

  await mkdir('tmp', { recursive: true });
  const shot = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join('tmp', 'extension-panel.png'), Buffer.from(shot.data, 'base64'));

  check('no page errors', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  page.close();
  browserCdp.close();
} catch (error) {
  check(error.message, false);
} finally {
  await stop();
}

report();