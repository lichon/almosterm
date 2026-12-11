/**
 * The service worker: it opens the side panel and keeps the guest host alive.
 * It is also the only context that may use `chrome.tabs`/`chrome.scripting`, so
 * the browser tools (`control.ts`) run here while their MCP server lives in the
 * offscreen document.
 */
import { installControl } from './control';

installControl();

// Clicking the toolbar icon opens the guest in the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// The guest lives in an offscreen document so closing the side panel only
// detaches the view. The panel asks for it before connecting.
let creating: Promise<void> | null = null;

async function ensureGuestHost(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  if (!creating) {
    creating = chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: ['WORKERS'],
        justification: 'Keep the Linux guest running while the side panel is closed.',
      })
      .finally(() => {
        creating = null;
      });
  }
  await creating;
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if ((message as { type?: string } | null)?.type !== 'guest.ensure') return;
  ensureGuestHost().then(
    () => respond({ ok: true }),
    (error) => respond({ error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
});

// --- Keyboard shortcut: open the panel (or keep it open) and focus the terminal.

let lastWindowId: number | undefined;

function rememberWindow(windowId: number | undefined): void {
  if (windowId !== undefined && windowId !== chrome.windows.WINDOW_ID_NONE) {
    lastWindowId = windowId;
  }
}

chrome.windows.onFocusChanged.addListener(rememberWindow);
chrome.tabs.onActivated.addListener(({ windowId }) => rememberWindow(windowId));
chrome.tabs.onUpdated.addListener((_tabId, _change, tab) => {
  if (tab.active) rememberWindow(tab.windowId);
});
chrome.windows.getLastFocused().then(
  (window) => rememberWindow(window?.id),
  () => {},
);

async function openPanel() {
  // Chrome 158 resolves this constant; older versions want a real window id.
  try {
    await chrome.sidePanel.open({ windowId: chrome.windows.WINDOW_ID_CURRENT });
    return;
  } catch {
    // try the focused window below
  }
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch {
    // no window to open in
  }
}

/** Ask the panel to focus its terminal; resolves whether Chrome also focused it. */
async function focusTerminal(): Promise<boolean> {
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'guest.focus' });
      if (reply?.ok) return reply.focused === true;
    } catch {
      // no panel listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Chrome gives an already-open side panel no keyboard focus (crbug 486495151),
 * and F6 can land on the omnibox instead. So when the panel cannot take focus,
 * a small bar in the focused page takes the keystrokes and forwards them to the
 * guest. Escape or a click anywhere ends it.
 */
async function startCapture(): Promise<boolean> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) return false;
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: captureKeyboard });
    return true;
  } catch {
    // chrome:// pages, the Web Store and other restricted pages
    return false;
  }
}

/** Runs in the page (injected, self-contained). */
function captureKeyboard(): void {
  const MARK = '__almostermKeyboard';
  const store = window as unknown as Record<string, { focus(): void } | undefined>;
  if (store[MARK]) {
    store[MARK]?.focus();
    return;
  }

  const send = (data: string | undefined): void => {
    if (!data) return;
    try {
      chrome.runtime.sendMessage({ type: 'guest.input', data });
    } catch {
      // the extension went away
    }
  };

  const previous = document.activeElement as HTMLElement | null;
  const bar = document.createElement('div');
  bar.id = 'almosterm-capture';
  bar.textContent = 'Typing to almosterm · Esc to stop';
  bar.style.cssText = [
    'position:fixed',
    'top:12px',
    'left:50%',
    'transform:translateX(-50%)',
    'z-index:2147483647',
    'padding:7px 12px',
    'border:1px solid #2a4a55',
    'border-left:3px solid #00e5ff',
    'border-radius:4px',
    'background:rgba(13,13,26,.97)',
    'color:#00e5ff',
    'font:12px ui-monospace,SFMono-Regular,Consolas,monospace',
    'box-shadow:0 8px 24px rgba(0,0,0,.45)',
    'pointer-events:none',
  ].join(';');

  const input = document.createElement('textarea');
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.setAttribute('spellcheck', 'false');
  input.style.cssText =
    'position:absolute;width:1px;height:1px;opacity:0;border:0;padding:0;resize:none;pointer-events:none';
  bar.appendChild(input);

  let composing = false;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    bar.remove();
    delete store[MARK];
    try {
      if (previous && previous.focus) previous.focus();
    } catch {
      // the element is gone
    }
  };

  const bytesFor = (event: KeyboardEvent): string | null => {
    const { key, ctrlKey, altKey, metaKey, shiftKey } = event;
    if (metaKey) return null;
    // AltGr arrives as Ctrl+Alt on Windows; it is text, not a control code.
    if (ctrlKey && altKey) return key.length === 1 ? key : null;
    if (ctrlKey) {
      if (key === ' ') return '\x00';
      if (key.length !== 1) return null;
      const code = key.toUpperCase().charCodeAt(0);
      return code >= 64 && code <= 95 ? String.fromCharCode(code - 64) : null;
    }
    switch (key) {
      case 'Enter':
        return '\r';
      case 'Backspace':
        return '\x7f';
      case 'Tab':
        return shiftKey ? '\x1b[Z' : '\t';
      case 'ArrowUp':
        return '\x1b[A';
      case 'ArrowDown':
        return '\x1b[B';
      case 'ArrowRight':
        return '\x1b[C';
      case 'ArrowLeft':
        return '\x1b[D';
      case 'Home':
        return '\x1b[H';
      case 'End':
        return '\x1b[F';
      case 'Insert':
        return '\x1b[2~';
      case 'Delete':
        return '\x1b[3~';
      case 'PageUp':
        return '\x1b[5~';
      case 'PageDown':
        return '\x1b[6~';
      case 'Escape':
        return null; // handled by the caller
    }
    if (key.length === 1) return (altKey ? '\x1b' : '') + key;
    return null;
  };

  input.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        stop();
        return;
      }
      // Let the browser paste into the textarea; the paste listener forwards it.
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return;
      // Plain text goes through the input event, where layouts and IME work.
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.stopPropagation();
        return;
      }
      const bytes = bytesFor(event);
      if (bytes === null) return;
      event.preventDefault();
      event.stopPropagation();
      send(bytes);
    },
    true,
  );

  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', (event) => {
    composing = false;
    send(event.data);
    input.value = '';
  });
  input.addEventListener('input', (event) => {
    const typed = event as InputEvent;
    if (composing || typed.isComposing) return;
    if (typed.data && typed.inputType?.startsWith('insert')) send(typed.data);
    input.value = '';
  });
  input.addEventListener('paste', (event) => {
    event.preventDefault();
    const text = event.clipboardData ? event.clipboardData.getData('text') : '';
    if (text) send(text.replace(/\r?\n/g, '\r'));
  });
  input.addEventListener('blur', () => {
    window.setTimeout(() => {
      if (document.activeElement !== input) stop();
    }, 0);
  });

  document.documentElement.appendChild(bar);
  store[MARK] = { focus: () => input.focus({ preventScroll: true }) };
  input.focus({ preventScroll: true });
}

chrome.commands.onCommand.addListener((command) => {
  if (command !== 'focus-guest') return;
  // No await before open(): some Chrome versions drop the command's user
  // gesture at the first one, so use the remembered window synchronously.
  const opened =
    lastWindowId !== undefined
      ? chrome.sidePanel.open({ windowId: lastWindowId }).catch(() => openPanel())
      : openPanel();
  opened.finally(async () => {
    if (await focusTerminal()) return;
    if (await startCapture()) return;
    // A restricted page cannot take the capture bar: ask for a click instead.
    chrome.runtime.sendMessage({ type: 'guest.hint' }).catch(() => {});
  });
});