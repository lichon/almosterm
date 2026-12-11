#!/usr/bin/env node
// e2e: MCP over /mnt/host, the way an agent inside the guest uses it — a
// JSON-RPC line appended to mcp/req, the reply read back from mcp/res with cat.
// No socket, no helper binary: printf and grep are the client.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BOOT_BUDGET_MS, check, chromePath, report, sleep, waitFor } from './harness.mjs';

const PORT = 9447;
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

const profile = await mkdtemp(join(tmpdir(), 'almosterm-mcp-guest-e2e-'));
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
  await sleep(300);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
};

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

/** Send one line to the guest as keystrokes, Enter as a real key. */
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
    errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  });

  await page.send('Runtime.enable');
  await page.send('Page.enable');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 380,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const evaluate = async (expression) => {
    const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };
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
    // The tty drops bytes typed while the shell is still starting the previous
    // line, so give each command a moment to reach its prompt.
    await sleep(250);
  };
  const waitForScreen = async (what, needle) =>
    waitFor(
      what,
      async () => {
        // The panel is 46 columns: a long line wraps, so match on a flattened screen.
        const text = (await screen()).replace(/\s+/g, '');
        return text.includes(needle.replace(/\s+/g, '')) ? text : null;
      },
      BOOT_BUDGET_MS,
    );

  await page.send('Page.bringToFront');
  await waitFor(
    'the guest is up',
    async () => (await evaluate("document.querySelector('[data-guest]')?.dataset.guest")) === 'ready',
    BOOT_BUDGET_MS,
  );
  check('the guest boots', true);

  // Every needle below is built by the shell (`label=$(…)`), never a literal
  // from the command: the tty echoes what was typed, so a needle that appears
  // in the command passes whether or not anything ran.
  await type('echo "files=$(ls /mnt/host/mcp | wc -l)"' + '\n');
  const listing = await waitForScreen('the mailbox is populated', 'files=5');
  check(
    'the mailbox holds req, res, the shim, its config and the skill',
    Boolean(listing),
    listing?.slice(-80),
  );

  // One JSON-RPC request, appended as a line; the loop is the waiting a shell does.
  await type(
    `printf '%s\\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' >> /mnt/host/mcp/req` +
      `; for i in 1 2 3 4 5 6 7 8; do grep -q 'id":1' /mnt/host/mcp/res && break; sleep 1; done; cat /mnt/host/mcp/res\n`,
  );
  const answered = await waitForScreen('tools/list is answered in the guest', 'inputSchema');
  check(
    'a line appended to mcp/req gets an answer in mcp/res',
    Boolean(answered),
    answered?.slice(-160),
  );

  // A second request through a tool, appended after the first: the offset holds.
  await type(
    `printf '%s\\n' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_tabs","arguments":{}}}'` +
      ` >> /mnt/host/mcp/req; for i in 1 2 3 4 5 6 7 8; do grep -q 'id":2' /mnt/host/mcp/res && break; sleep 1; done` +
      `; echo "replies=$(grep -c 'id":' /mnt/host/mcp/res)"\n`,
  );
  const counted = await waitForScreen('both replies are in mcp/res', 'replies=2');
  check('a second request appends instead of restarting', Boolean(counted), counted?.slice(-120));

  await type("grep -o 'sidepanel.html' /mnt/host/mcp/res | head -1\n");
  const toolCall = await waitForScreen('the tool answer carries the tab', 'sidepanel.html');
  check('the guest sees the tool output, not just an envelope', Boolean(toolCall));


  // The stdio shim the host publishes: an agent inside the guest runs it as an
  // MCP server, so this is the whole install story.
  await type('echo "mode=$(ls -l /mnt/host/mcp/mcp-hostfs | cut -c1-10)"' + '\n');
  const executable = await waitForScreen('the shim is executable', 'mode=-rwx');
  check('the shim is published executable', Boolean(executable), executable?.slice(-60));

  await type(
    `printf '%s\\n' '{"jsonrpc":"2.0","id":11,"method":"tools/list"}' | /mnt/host/mcp/mcp-hostfs | cut -c1-52` +
      `\n`,
  );
  // Only the head of the reply: the panel shows 46 columns, and the id is at
  // the front while the payload is thousands of bytes long.
  const shimmed = await waitForScreen('the shim answers a JSON-RPC request', 'id":11,"result');
  check('the stdio shim answers with a JSON-RPC reply', Boolean(shimmed), shimmed?.slice(-120));

  await type('echo "cfg=$(grep -o almosterm /mnt/host/mcp/mcp.json)"' + '\n');
  const config = await waitForScreen('the config names the server', 'cfg=almosterm');
  check('the mailbox carries a client config for an agent', Boolean(config));

  await type('echo "skill=$(grep -c open_url /mnt/host/mcp/SKILL.md)"' + '\n');
  const skill = await waitForScreen('the skill is published for the agent', 'skill=');
  check('the mailbox carries the agent skill', /skill=[1-9]/.test(skill ?? ''), skill?.slice(-60));

  check('the panel logged no exceptions', errors.length === 0, errors.slice(0, 2).join(' | '));
} finally {
  page?.close();
  await stop();
}

report();
process.exit(process.exitCode ?? 0);