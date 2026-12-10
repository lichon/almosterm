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
  page.onMessage((message) => {
    if (message.method === 'Runtime.exceptionThrown') {
      pageErrors.push(
        message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text,
      );
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      pageErrors.push(message.params.args.map((arg) => arg.description ?? arg.value).join(' '));
    }
  });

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
    !layout.overflow && layout.terminal > 0,
    `width ${layout.width}, terminal ${Math.round(layout.terminal)}, status ${Math.round(layout.statusHeight)}`,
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