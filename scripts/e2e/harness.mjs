// Shared harness for the browser e2e: Vite dev server + headless Chrome over CDP.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BOOT_BUDGET_MS = 10_000;

const PORT = 5199;
const CDP_PORT = 9333;
const APP = `http://localhost:${PORT}/`;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
export function check(name, ok, detail = '') {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
}

export function report() {
  const failed = checks.filter((entry) => !entry.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
}

export function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((path) => path && existsSync(path));
}

export async function waitFor(what, probe, budgetMs) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const value = await probe().catch(() => undefined);
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`${what}: not reached within ${budgetMs} ms`);
}

/** Start the app in headless Chrome and drive it over CDP. */
export async function launchApp() {
  // E2E_APP tests a deployment instead of starting a local server.
  const deployed = process.env.E2E_APP;
  // E2E_QUERY appends ?cpus=2&mem=2g to the local app URL.
  const appUrl = deployed ?? `${APP}${process.env.E2E_QUERY ?? ''}`;
  if (!deployed && !existsSync('public/distros/alpine.erofs')) {
    throw new Error('public/distros/alpine.erofs is missing: run `npm run fetch-distro` first');
  }
  const chrome = chromePath();
  if (!chrome) throw new Error('no Chrome found (set CHROME_PATH)');

  const profile = await mkdtemp(join(tmpdir(), 'almosterm-e2e-'));
  const children = [];
  const start = (command, args) => {
    const child = spawn(command, args, { stdio: 'ignore' });
    children.push(child);
    return child;
  };
  const stopAll = () => {
    for (const child of children) if (!child.killed) child.kill();
  };

  try {
    if (!deployed) {
      // E2E_PREVIEW=1 drives the built app through `wrangler dev` (the real
      // Worker: isolation headers, Range-capable image route). Build first.
      start(process.execPath, process.env.E2E_PREVIEW
        ? [join('node_modules', 'wrangler', 'bin', 'wrangler.js'), 'dev', '--port', String(PORT), '--local']
        : [join('node_modules', 'vite', 'bin', 'vite.js'), '--port', String(PORT), '--strictPort']);
      await waitFor('app server', async () => (await fetch(appUrl)).ok, 20_000);
    }

    start(chrome, [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-allow-origins=*',
      'about:blank',
    ]);
    await waitFor(
      'chrome devtools',
      async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).ok,
      20_000,
    );

    const target = await (
      await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(appUrl)}`, { method: 'PUT' })
    ).json();

    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('cannot connect to the page target'));
    });

    const pageErrors = [];
    /** Guest-image requests: the kernel fetches them from a worker of its own. */
    const imageTraffic = new Map();
    let nextId = 0;
    const pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined) {
        pending.get(message.id)?.(message);
        pending.delete(message.id);
        return;
      }
      if (message.method === 'Target.attachedToTarget') {
        send('Network.enable', {}, message.params.sessionId).catch(() => {});
        return;
      }
      if (message.method === 'Network.requestWillBeSent') {
        const { requestId, request } = message.params;
        if (request.url.includes('/distros/')) {
          imageTraffic.set(requestId, { url: request.url, range: request.headers.range ?? '-', bytes: 0 });
        }
        return;
      }
      if (message.method === 'Network.responseReceived') {
        const entry = imageTraffic.get(message.params.requestId);
        if (entry) entry.status = message.params.response.status;
        return;
      }
      if (message.method === 'Network.loadingFinished') {
        const entry = imageTraffic.get(message.params.requestId);
        if (entry) entry.bytes = message.params.encodedDataLength;
        return;
      }
      if (message.method === 'Runtime.exceptionThrown') {
        pageErrors.push(
          message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text,
        );
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        pageErrors.push(message.params.args.map((arg) => arg.description ?? arg.value).join(' '));
      }
    };

    const send = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (message) =>
          message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result),
        );
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });

    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
      return result.result.value;
    };

    await send('Runtime.enable');
    await send('Page.enable');
    // Log network from the page and from the workers it spawns.
    await send('Network.enable');
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    // Key events only reach a target that is the front tab.
    await send('Page.bringToFront');

    const state = () => evaluate(`document.querySelector('[data-guest]')?.dataset.guest`);
    const screen = () =>
      evaluate(
        "Array.from(document.querySelectorAll('.xterm-rows > div'), (row) => row.textContent).join(String.fromCharCode(10))",
      );

    /** Type like a user: key events on xterm's textarea, Enter as a real key. */
    const type = async (text) => {
      await evaluate(`document.querySelector('.xterm-helper-textarea')?.focus()`);
      for (const char of text) {
        if (char === '\n') {
          const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
          await send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
        } else {
          await send('Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char, unmodifiedText: char });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
        }
      }
    };

    const waitForState = (wanted, budgetMs = BOOT_BUDGET_MS) =>
      waitFor(`guest state ${wanted}`, async () => (await state()) === wanted, budgetMs);

    const waitForScreen = (needle, budgetMs = BOOT_BUDGET_MS) =>
      waitFor(`"${needle}" on screen`, async () => (await screen()).includes(needle), budgetMs);

    return {
      evaluate,
      type,
      /**
       * Press one key with modifiers: `pressKey('u', 'KeyU', 2)` is Ctrl+U.
       * Named keys (Backspace, Delete, arrows) need their real virtual key
       * code as the fourth argument; the default derives one from the name,
       * which is only right for single characters.
       */
      async pressKey(key, code, modifiers = 0, vk) {
        await evaluate(`document.querySelector('.xterm-helper-textarea')?.focus()`);
        const base = {
          key,
          code,
          modifiers,
          windowsVirtualKeyCode: vk ?? key.toUpperCase().charCodeAt(0),
        };
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      },
      state,
      screen,
      waitForState,
      waitForScreen,
      /** Reload and wait for the new document (the old one keeps answering for a while). */
      async reload() {
        const before = await evaluate('performance.timeOrigin');
        await send('Page.reload', { ignoreCache: false });
        await waitFor(
          'reload',
          async () => (await evaluate('performance.timeOrigin')) !== before,
          15_000,
        );
      },
      /** Bytes the guest image cost over the network, and the requests behind them. */
      imageTraffic() {
        const requests = [...imageTraffic.values()];
        return { bytes: requests.reduce((total, entry) => total + entry.bytes, 0), requests };
      },
      /** Forget the image traffic seen so far. */
      resetImageTraffic() {
        imageTraffic.clear();
      },
      pageErrors,
      async close() {
        socket.close();
        stopAll();
        await sleep(300);
        await rm(profile, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (error) {
    stopAll();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
