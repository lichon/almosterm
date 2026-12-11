#!/usr/bin/env node
// e2e: the browser tools work end to end — an extension page opens an MCP
// session over a port, the offscreen host serves it, the service worker does
// the chrome.* work, and a real page is snapshotted, clicked and typed into.
//
// The fixture is a real HTTP page (host permissions cover http), not a stub:
// the tools have to reach a tab the extension did not open itself.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BOOT_BUDGET_MS, check, chromePath, report, sleep, waitFor } from './harness.mjs';

const PORT = 9445;
const FIXTURE_PORT = 9446;
const extension = resolve('dist-extension');

const FIXTURE = `<!doctype html>
<html><head><meta charset="utf-8"><title>mcp fixture</title></head>
<body>
  <h1>mcp fixture page</h1>
  <button id="add">Add one</button>
  <p id="count">count 0</p>
  <label for="name">Name</label>
  <input id="name" placeholder="your name">
  <script>
    let count = 0;
    document.querySelector('#add').addEventListener('click', () => {
      count += 1;
      document.querySelector('#count').textContent = 'count ' + count;
    });
  </script>
</body></html>`;

const STRICT = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="content-security-policy" content="require-trusted-types-for 'script'">
<title>trusted types</title></head>
<body><h1>trusted types page</h1>
<script>
  // Proves the policy is enforced: a raw-string eval is refused here.
  let verdict = 'eval allowed';
  try { eval('1'); } catch { verdict = 'eval blocked'; }
  document.title = 'trusted types ' + verdict;
</script>
</body></html>`;

if (!existsSync(join(extension, 'manifest.json'))) {
  console.log('dist-extension/ is missing: run `npm run build:extension` first');
  process.exit(1);
}

const chrome = chromePath();
if (!chrome) {
  console.log('no Chrome found (set CHROME_PATH)');
  process.exit(1);
}

const fixture = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(request.url.startsWith('/strict') ? STRICT : FIXTURE);
});
await new Promise((done) => fixture.listen(FIXTURE_PORT, '127.0.0.1', done));

const profile = await mkdtemp(join(tmpdir(), 'almosterm-mcp-e2e-'));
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
    '--enable-unsafe-extension-debugging',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const stop = async () => {
  browser.kill();
  fixture.close();
  await sleep(300);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
};

/** A tiny CDP client: request/response plus event subscriptions. */
async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve_, reject) => {
    socket.onopen = resolve_;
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
    onMessage(listener) {
      listeners.add(listener);
    },
    send(method, params = {}) {
      return new Promise((resolve_, reject) => {
        const id = ++nextId;
        pending.set(id, (message) =>
          message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve_(message.result),
        );
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      socket.close();
    },
  };
}

/**
 * The client the test drives: one `almosterm.agent` port, JSON-RPC over it.
 * It asks for the guest host first — the offscreen document is what answers
 * the port, and a port opened before it exists would reach nobody.
 */
const CLIENT = `window.__mcp = (() => {
  let port = null;
  const pending = new Map();
  let nextId = 0;
  const ensure = async () => {
    if (port) return port;
    await chrome.runtime.sendMessage({ type: 'guest.ensure' }).catch(() => {});
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await chrome.offscreen.hasDocument().catch(() => false)) break;
      await new Promise((done) => setTimeout(done, 100));
    }
    port = chrome.runtime.connect({ name: 'almosterm.agent' });
    port.onMessage.addListener((message) => {
      const entry = pending.get(message && message.id);
      if (entry) { pending.delete(message.id); entry(message); }
    });
    port.onDisconnect.addListener(() => { port = null; });
    return port;
  };
  const rpc = async (method, params) => {
    const target = await ensure();
    const id = ++nextId;
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ': timed out')); }, 8000);
      pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
      target.postMessage({ jsonrpc: '2.0', id, method, params: params || {} });
    });
    return reply;
  };
  return {
    rpc,
    call: (name, args) => rpc('tools/call', { name, arguments: args || {} }),
  };
})();
true`;

let page;
try {
  await waitFor('chrome devtools', async () => (await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok, 20_000);
  const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  const browserCdp = await connect(version.webSocketDebuggerUrl);

  const { id } = await browserCdp.send('Extensions.loadUnpacked', { path: extension });
  check('the extension loads unpacked', Boolean(id), id);

  const target = await (
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`chrome-extension://${id}/sidepanel.html`)}`, {
      method: 'PUT',
    })
  ).json();
  page = await connect(target.webSocketDebuggerUrl);

  const errors = [];
  page.onMessage((message) => {
    if (message.method !== 'Runtime.exceptionThrown') return;
    errors.push(
      message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text,
    );
  });
  await page.send('Runtime.enable');
  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };

  await waitFor('the panel is up', async () => (await evaluate('document.readyState')) === 'complete', 20_000);
  await evaluate(CLIENT);

  // The same server, reached the way a person reaches it: `#mcp` at the prompt.
  await page.send('Page.enable');
  await page.send('Page.bringToFront');
  const screen = () =>
    evaluate(
      "Array.from(document.querySelectorAll('.xterm-rows > div'), (row) => row.textContent).join(String.fromCharCode(10))",
    );
  const type = async (text) => {
    await evaluate("document.querySelector('.xterm-helper-textarea')?.focus()");
    for (const char of text) {
      if (char === '\n') {
        const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
        await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' });
        await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
        continue;
      }
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: char, text: char, unmodifiedText: char });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
    }
  };

  const rpc = (method, params = {}) => evaluate(`__mcp.rpc(${JSON.stringify(method)}, ${JSON.stringify(params)})`);
  const call = (name, args = {}) => evaluate(`__mcp.call(${JSON.stringify(name)}, ${JSON.stringify(args)})`);
  const textOf = (reply) => (reply?.result?.content ?? []).map((part) => part.text).join('\n');
  const rpcError = (reply) => (reply?.error ? `${reply.error.code}: ${reply.error.message}` : '');

  const initialized = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'almosterm-e2e', version: '0' },
  });
  check(
    'initialize answers as almosterm',
    initialized?.result?.serverInfo?.name === 'almosterm' &&
      typeof initialized?.result?.protocolVersion === 'string',
    rpcError(initialized) || `${initialized?.result?.serverInfo?.name} ${initialized?.result?.protocolVersion}`,
  );

  check('initialize tells the agent it can drive the browser', /open_url/.test(initialized?.result?.instructions ?? ''));

  const listed = await rpc('tools/list');
  const tools = listed?.result?.tools ?? [];
  const names = tools.map((tool) => tool.name);
  check(
    'tools/list names the tools by intent, not by tab',
    names.length === 9 && names.includes('open_url') && names.includes('list_tabs') && names.includes('close_tab'),
    names.join(', '),
  );
  check(
    'every tool carries a title and a description',
    tools.every((tool) => typeof tool.title === 'string' && tool.title.length > 3 && tool.description.length > 30),
    tools.map((tool) => tool.title).join(' · '),
  );

  const url = `http://127.0.0.1:${FIXTURE_PORT}/`;
  const opened = await call('open_url', { url });
  const tabId = Number(/tab (\d+)/.exec(textOf(opened))?.[1]);
  check('open_url opens the fixture', Number.isFinite(tabId) && textOf(opened).includes('mcp fixture'), textOf(opened));

  const first = await call('snapshot', { tabId });
  const tree = textOf(first);
  check(
    'snapshot describes the page',
    tree.includes('mcp fixture page') && tree.includes('button "Add one"') && tree.includes('textbox "your name"'),
    tree.split('\n').slice(1, 6).join(' | '),
  );

  const buttonRef = Number(/button "Add one" \[ref=(\d+)\]/.exec(tree)?.[1]);
  const fieldRef = Number(/textbox "your name" \[ref=(\d+)\]/.exec(tree)?.[1]);
  check('snapshot mints refs', Number.isFinite(buttonRef) && Number.isFinite(fieldRef), `${buttonRef}, ${fieldRef}`);

  const clicked = await call('click', { tabId, ref: buttonRef });
  check('click reaches the page', /clicked button "Add one"/.test(textOf(clicked)), rpcError(clicked) || textOf(clicked));

  const diff = await call('snapshot', { tabId, diff: true });
  check(
    'a snapshot diff shows what the click changed',
    textOf(diff).includes('+ text "count 1"') && !textOf(diff).includes('- text "count 1"'),
    textOf(diff).replace(/\n/g, ' | '),
  );

  const typed = await call('type', { tabId, ref: fieldRef, text: 'hello' });
  const after = textOf(await call('snapshot', { tabId }));
  check(
    'type lands in the field',
    /typed into textbox "your name"/.test(textOf(typed)) && after.includes('value="hello"'),
    rpcError(typed) || after.split('\n').find((line) => line.includes('value=')),
  );

  const evaluated = await call('evaluate', { tabId, expression: 'document.title + ":" + (1 + 1)' });
  check('evaluate runs in the page', textOf(evaluated).includes('mcp fixture:2'), textOf(evaluated));

  // A Trusted Types page refuses raw-string scripts, so evaluate has to mint a
  // TrustedScript through a policy instead of handing the string over.
  const strict = await call('open_url', { url: `${url}strict` });
  const strictTabId = Number(/tab (\d+)/.exec(textOf(strict))?.[1]);
  check(
    'the strict fixture enforces Trusted Types',
    JSON.stringify(textOf(await call('evaluate', { tabId: strictTabId, expression: 'document.title' }))).includes(
      'eval blocked',
    ),
    textOf(strict),
  );
  const strictValue = await call('evaluate', { tabId: strictTabId, expression: 'document.title.length > 0 && 2 + 2' });
  check('evaluate reaches a Trusted Types page', textOf(strictValue).includes('4'), textOf(strictValue));
  await call('close_tab', { tabId: strictTabId });

  const unknown = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
  check('an unknown tool is a JSON-RPC error', unknown?.error?.code === -32602, rpcError(unknown));

  const closed = await call('close_tab', { tabId });
  const remaining = textOf(await call('list_tabs'));
  check(
    'close_tab closes it',
    /closed tab \d+/.test(textOf(closed)) && !remaining.includes(url),
    rpcError(closed) || remaining.split('\n').slice(0, 3).join(' | '),
  );

  const extensionPage = await call('open_extension_page', {});
  const extensionTabId = Number(/tab (\d+)/.exec(textOf(extensionPage))?.[1]);
  check(
    "open_extension_page opens the extension's page in Chrome",
    Number.isFinite(extensionTabId) && textOf(extensionPage).includes(`chrome://extensions/?id=${id}`),
    rpcError(extensionPage) || textOf(extensionPage),
  );
  const listedAfter = textOf(await call('list_tabs'));
  check(
    'the extension page is a real tab the user can see',
    listedAfter.includes(`chrome://extensions/?id=${id}`),
    listedAfter.split('\n').slice(0, 3).join(' | '),
  );
  await call('close_tab', { tabId: extensionTabId });

  await waitFor('the guest is up', async () => (await evaluate("document.querySelector('[data-guest]')?.dataset.guest")) === 'ready', BOOT_BUDGET_MS);

  await type('#mcp tools\n');
  const listedOnScreen = await waitFor(
    '#mcp tools names the tools',
    async () => {
      const text = await screen();
      return text.includes('list_tabs') && text.includes('evaluate') ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('#mcp tools lists them at the prompt', Boolean(listedOnScreen));

  await type('#mcp call list_tabs\n');
  const calledOnScreen = await waitFor(
    '#mcp call prints the tools output',
    async () => {
      // The panel is 46 columns wide, so a tab line wraps: match on a flattened
      // screen instead of a row.
      const text = (await screen()).replace(/\s+/g, '');
      return text.includes('sidepanel.html') ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('#mcp call runs a tool', Boolean(calledOnScreen), calledOnScreen?.slice(0, 120));

  await type('#mcp\n');
  const usageOnScreen = await waitFor(
    '#mcp prints its usage',
    async () => {
      const text = await screen();
      return text.includes('list the tools') ? text : null;
    },
    BOOT_BUDGET_MS,
  ).catch(() => null);
  check('#mcp alone explains itself', Boolean(usageOnScreen));

  check('the client page logged no exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
} finally {
  page?.close();
  await stop();
}

report();
process.exit(process.exitCode ?? 0);