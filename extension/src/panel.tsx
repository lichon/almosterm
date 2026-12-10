import React from 'react';
import ReactDOM from 'react-dom/client';
import App from '../../src/App';

const rootEl = document.getElementById('root');
if (!rootEl) throw new Error('Root element not found');

// No StrictMode: it mounts twice, and each mount would spawn a kernel worker
// and dispose an xterm instance (whose viewport then refreshes itself torn down).
ReactDOM.createRoot(rootEl).render(<App />);
// The keyboard shortcut asks the panel to focus its terminal. Before the
// terminal has mounted, say nothing: the service worker retries.
chrome.runtime.onMessage.addListener(
  (message: unknown, _sender: unknown, respond: (reply?: unknown) => void) => {
    const type = (message as { type?: string } | null)?.type;
    if (type === 'guest.hint') {
      showFocusHint();
      respond({ ok: true });
      return;
    }
    if (type !== 'guest.focus') return;
    const input = document.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    if (!input) return;
    window.focus();
    input.focus({ preventScroll: true });
    // `focused` tells the service worker whether Chrome gave the panel keyboard
    // focus; when it did not, the shortcut captures keys in the page instead.
    respond({ ok: true, focused: document.hasFocus() });
  },
);

/** Only shown when the page cannot be captured either (chrome:// etc.). */
function showFocusHint(): void {
  document.querySelector('.focus-hint')?.remove();
  const hint = document.createElement('div');
  hint.className = 'focus-hint';
  hint.textContent = 'Click the terminal to type';
  document.body.appendChild(hint);
  window.setTimeout(() => hint.remove(), 5000);
}

window.addEventListener('focus', () => document.querySelector('.focus-hint')?.remove());
