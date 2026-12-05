/**
 * Terminal-local commands: a line starting with `#` typed at a fresh prompt is
 * handled in the page and never reaches the guest, e.g. `#reload`.
 */

const PREFIX = '#';

export interface LocalCommandContext {
  /** Echo text into the terminal; the guest does not echo local lines. */
  echo(text: string): void;
  /** Text currently on the terminal screen. */
  screen(): string;
  /** Flush the guest and reload the page. */
  reload(): void;
  /** Show a short message in the status bar. */
  notify(text: string): void;
}

interface LocalCommand {
  usage: string;
  summary: string;
  run(args: string, context: LocalCommandContext): string | void;
}

const COMMANDS: Record<string, LocalCommand> = {
  help: {
    usage: '#help',
    summary: 'List the local commands',
    run: () =>
      Object.values(COMMANDS)
        .map((command) => `${command.usage.padEnd(13)} ${command.summary}`)
        .join('\n'),
  },
  reload: {
    usage: '#reload',
    summary: 'Reload the page (the guest is shut down cleanly first)',
    run: (_args, context) => {
      context.notify('reloading');
      context.reload();
    },
  },
  tts: {
    usage: '#tts [text]',
    summary: 'Read text out loud, or the screen when no text is given',
    run: (args, context) => {
      const text = (args || context.screen()).replace(/\s+/g, ' ').trim();
      if (!text) return 'nothing to read out';
      if (!('speechSynthesis' in window)) return 'this browser has no speech synthesis';
      window.speechSynthesis.cancel();
      window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
    },
  },
};

export class LocalInput {
  /** What we forwarded to the guest since the last newline. */
  private typed = '';
  /** The local line being edited, or null when keystrokes go to the guest. */
  private buffer: string | null = null;

  constructor(private readonly context: LocalCommandContext) {}

  /** Handle one keystroke chunk; returns the bytes the guest should receive. */
  handle(data: string): string {
    if (this.buffer === null) {
      // A `#` opens a local line only at the start of a fresh prompt.
      if (this.typed !== '' || !data.startsWith(PREFIX)) {
        this.remember(data);
        return data;
      }
      this.buffer = PREFIX;
      this.context.echo(PREFIX);
      data = data.slice(PREFIX.length);
    }
    if (data.startsWith('\x1b')) return ''; // arrows and friends do nothing here

    let forwarded = '';
    for (const char of data) {
      const guestBytes = this.type(char);
      if (guestBytes) forwarded += guestBytes;
    }
    return forwarded;
  }

  private remember(data: string): void {
    if (data.startsWith('\x1b')) return; // escape sequences are not line content
    const cut = Math.max(data.lastIndexOf('\r'), data.lastIndexOf('\n'));
    if (cut >= 0) this.typed = data.slice(cut + 1);
    else this.typed += data;
  }

  private type(char: string): string {
    const buffer = this.buffer ?? PREFIX;
    switch (char) {
      case '\r':
      case '\n':
        this.buffer = null;
        this.context.echo('\r\n');
        this.execute(buffer);
        return '\r'; // ask the shell to redraw its prompt
      case '\x7f':
      case '\b': {
        this.context.echo('\b \b');
        // Backspacing over the `#` leaves local mode; the guest saw nothing.
        if (buffer.length <= PREFIX.length) this.buffer = null;
        else this.buffer = buffer.slice(0, -1);
        return '';
      }
      case '\x03': // Ctrl+C drops the local line
        this.buffer = null;
        this.context.echo('^C\r\n');
        return '\r';
      case '\t':
        return '';
      default:
        if (char < ' ') return '';
        this.buffer = buffer + char;
        this.context.echo(char);
        return '';
    }
  }

  private execute(buffer: string): void {
    const [name = '', ...args] = buffer.slice(PREFIX.length).trim().split(/\s+/);
    if (!name) {
      this.print('#help lists the local commands');
      return;
    }
    const command = COMMANDS[name];
    if (!command) {
      this.print(`unknown local command '${name}'; #help lists them`);
      return;
    }
    const result = command.run(args.join(' '), this.context);
    if (typeof result === 'string' && result) this.print(result);
  }

  private print(text: string): void {
    this.context.echo(`${text.replace(/\n/g, '\r\n')}\r\n`);
  }
}
