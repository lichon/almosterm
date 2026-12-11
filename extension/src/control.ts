/**
 * The privileged half of the browser tools: the service worker owns
 * `chrome.tabs` and `chrome.scripting`, the offscreen document (where the MCP
 * server lives) may not use either. Every call is one message, which is also
 * what wakes this worker — a `Port` would leave a dead handle behind.
 */
import { pageCall } from './mcp/page';

type Args = Record<string, unknown>;

/** How long a navigation may take before the tools report what they have. */
const NAV_TIMEOUT_MS = 15_000;
/** A tab keeps saying `complete` for the old document for a moment after update(). */
const SETTLE_MS = 120;

export function installControl(): void {
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    const typed = message as { type?: string; method?: string; args?: Args } | null;
    if (typed?.type !== 'control.call') return;
    run(String(typed.method ?? ''), typed.args ?? {}).then(
      (value) => respond({ ok: true, value }),
      (error) => respond({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  });
}

async function run(method: string, args: Args): Promise<unknown> {
  switch (method) {
    case 'tabs.list': {
      const tabs = await chrome.tabs.query({});
      return tabs.map(summarize);
    }
    case 'tabs.create': {
      const url = text(args, 'url');
      const tab = await chrome.tabs.create({ url, active: args.active !== false });
      if (tab.id === undefined) return summarize(tab);
      return summarize(await settle(tab.id));
    }
    case 'tabs.navigate': {
      const tabId = number(args, 'tabId');
      await chrome.tabs.update(tabId, { url: text(args, 'url') });
      return summarize(await settle(tabId));
    }
    case 'extension.page': {
      // The extension's own page in Chrome: settings, permissions, site
      // access, the shortcut and errors. Chrome owns it, so the page tools
      // cannot script it.
      const url = `chrome://extensions/?id=${chrome.runtime.id}`;
      const tab = await chrome.tabs.create({ url, active: args.active !== false });
      if (tab.id === undefined) return summarize(tab);
      return summarize(await settle(tab.id));
    }
    case 'tabs.remove':
      await chrome.tabs.remove(number(args, 'tabId'));
      return null;
    case 'page.call':
      return await pageCallIn(number(args, 'tabId'), text(args, 'kind'), record(args.args));
    default:
      throw new Error(`unknown control method ${method}`);
  }
}

/** Run one page function and hand back what it returned. */
async function pageCallIn(tabId: number, kind: string, inner: Args): Promise<unknown> {
  // `evaluate` needs the page's own world (and its CSP decides); the rest of
  // the tools only touch the DOM, which the isolated world shares.
  const world = kind === 'evaluate' ? 'MAIN' : 'ISOLATED';
  let results: chrome.scripting.InjectionResult[];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageCall,
      args: [kind, inner],
      world,
    });
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} — the extension may not script this tab`,
    );
  }
  const injection = results[0];
  if (!injection) throw new Error('the page did not run the script');
  return injection.result ?? null;
}

/** Wait for the tab to finish loading, or give up and report where it is. */
async function settle(tabId: number): Promise<chrome.tabs.Tab> {
  await sleep(SETTLE_MS);
  const deadline = Date.now() + NAV_TIMEOUT_MS;
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete' || Date.now() > deadline) return tab;
    await sleep(150);
  }
}

function summarize(tab: chrome.tabs.Tab): Record<string, unknown> {
  return { id: tab.id, title: tab.title ?? '', url: tab.url ?? '', active: tab.active, status: tab.status ?? '' };
}

function number(args: Args, name: string): number {
  const value = args[name];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
}

function text(args: Args, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value === '') throw new Error(`${name} must be a non-empty string`);
  return value;
}

function record(value: unknown): Args {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Args) : {};
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));