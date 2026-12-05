import React, { useEffect, useRef } from 'react';
import { Terminal as XTerm } from 'xterm';
import { FitAddon } from 'xterm-addon-fit';
import { WebLinksAddon } from 'xterm-addon-web-links';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import 'xterm/css/xterm.css';

export interface TerminalApi {
  write(data: string | Uint8Array): void;
  clear(): void;
  /** The rows currently on screen, as plain text. */
  readScreen(): string;
}

interface TerminalProps {
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
  onReady: (api: TerminalApi) => void;
  onDropFile: (file: File) => void;
}

/** xterm.js wired to the guest's pty: keystrokes out, bytes in, size on resize. */
export const Terminal: React.FC<TerminalProps> = (props) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const handlers = useRef(props);

  useEffect(() => {
    handlers.current = props;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new XTerm({
      theme: {
        background: '#0d0d1a',
        foreground: '#e0e0e0',
        cursor: '#00e5ff',
        cursorAccent: '#0d0d1a',
        selectionBackground: '#333366',
        black: '#1a1a2e',
        red: '#ff5555',
        green: '#50fa7b',
        yellow: '#ffb86c',
        blue: '#00e5ff',
        magenta: '#bd93f9',
        cyan: '#8be9fd',
        white: '#e0e0e0',
        brightBlack: '#444466',
        brightRed: '#ff6e67',
        brightGreen: '#5af78e',
        brightYellow: '#ffb86c',
        brightBlue: '#00e5ff',
        brightMagenta: '#bd93f9',
        brightCyan: '#8be9fd',
        brightWhite: '#ffffff',
      },
      fontSize: 14,
      fontFamily: "'Fira Code', 'Cascadia Code', 'JetBrains Mono', 'Consolas', monospace",
      cursorBlink: true,
      // The clipboard addon uses the proposed OSC 52 parser.
      allowProposedApi: true,
      scrollback: 5000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());
    term.loadAddon(new ClipboardAddon());
    term.open(container);

    term.onData((data) => handlers.current.onInput(data));

    // Copy on select
    term.onSelectionChange(() => {
      const selection = term.getSelection();
      if (selection) {
        navigator.clipboard.writeText(selection).catch(() => {});
      }
    });

    let size = { cols: term.cols, rows: term.rows };

    const fit = () => {
      try {
        fitAddon.fit();
      } catch {
        return; // renderer not laid out yet
      }
      if (term.cols !== size.cols || term.rows !== size.rows) {
        size = { cols: term.cols, rows: term.rows };
        handlers.current.onResize(size.cols, size.rows);
      }
    };

    // Defer the first fit until the browser has laid the container out.
    requestAnimationFrame(() => {
      fit();
      handlers.current.onResize(size.cols, size.rows);
      handlers.current.onReady({
        write: (data) => {
          try {
            term.write(data);
          } catch {
            // terminal disposed
          }
        },
        clear: () => {
          try {
            term.clear();
          } catch {
            // terminal disposed
          }
        },
        readScreen: () => {
          try {
            const buffer = term.buffer.active;
            const lines: string[] = [];
            for (let row = 0; row < term.rows; row++) {
              const line = buffer.getLine(buffer.viewportY + row);
              if (line) lines.push(line.translateToString(true));
            }
            return lines.join('\n').trim();
          } catch {
            return '';
          }
        },
      });
      term.focus();
    });

    // Drag & drop files into the guest
    let depth = 0;
    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    const onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      if (++depth === 1) {
        container.style.outline = '2px dashed #00e5ff';
        container.style.outlineOffset = '-4px';
      }
    };
    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      if (--depth === 0) {
        container.style.outline = '';
        container.style.outlineOffset = '';
      }
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      depth = 0;
      container.style.outline = '';
      container.style.outlineOffset = '';
      const file = e.dataTransfer?.files?.[0];
      if (file) handlers.current.onDropFile(file);
    };

    container.addEventListener('dragover', onDragOver);
    container.addEventListener('dragenter', onDragEnter);
    container.addEventListener('dragleave', onDragLeave);
    container.addEventListener('drop', onDrop);

    const focus = () => term.focus();
    container.addEventListener('click', focus);
    window.addEventListener('focus', focus);

    const observer = new ResizeObserver(fit);
    observer.observe(container);

    return () => {
      observer.disconnect();
      container.removeEventListener('click', focus);
      window.removeEventListener('focus', focus);
      container.removeEventListener('dragover', onDragOver);
      container.removeEventListener('dragenter', onDragEnter);
      container.removeEventListener('dragleave', onDragLeave);
      container.removeEventListener('drop', onDrop);
      term.dispose();
    };
  }, []);

  return <div ref={containerRef} style={{ width: '100%', height: '100%' }} />;
};
