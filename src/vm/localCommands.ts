/**
 * Terminal-local commands: a line starting with `#` typed at a fresh prompt is
 * handled in the page and never reaches the guest, e.g. `#reload`.
 */
import { speak } from '../speech';
import type { AgentClient, AgentReply } from './agent';

const PREFIX = '#';

/** What `#config` reads and writes; the page owns persistence. */
export interface LocalConfig {
  /** The setting names `#config` accepts, in display order. */
  readonly names: readonly string[];
  /** A setting as `#config` prints it (secrets redacted). */
  describe(name: string): string;
  /** Store a value (`default` clears it); returns the line to print. */
  set(name: string, value: string): string;
  /** One line describing the Realtime room connection. */
  room(): string;
}

/** The joined Realtime room, as `#c` sees it. */
export interface LocalChannel {
  /** Send a line; resolves with the line to print, so a failure reads like a result. */
  send(text: string): Promise<string>;
}

export interface LocalCommandContext {
  /** Echo text into the terminal; the guest does not echo local lines. */
  echo(text: string): void;
  /** Text currently on the terminal screen. */
  screen(): string;
  /** Flush the guest and reload the page. */
  reload(): void;
  /** Stop the guest, wipe its disk and reload (asks first). */
  reset(): void;
  /** Show a short message in the status bar. */
  notify(text: string): void;
  /** Settings `#config` reads and writes. */
  config: LocalConfig;
  /** The room `#c` sends into. */
  channel: LocalChannel;
  /** The browser tools' server, or null when this build has none. */
  readonly mcp: AgentClient | null;
  /** The speech rate `#tts` reads at, matching the `tts-speed` setting. */
  ttsSpeed(): number;
}

interface LocalCommand {
  usage: string;
  summary: string;
  run(args: string, context: LocalCommandContext): string | void | Promise<string | void>;
}

const COMMANDS: Record<string, LocalCommand> = {
  help: {
    usage: '#help',
    summary: 'List the local commands',
    run: () =>
      Object.values(COMMANDS)
        .map((command) => `${command.usage.padEnd(24)} ${command.summary}`)
        .join('\n'),
  },
  config: {
    usage: '#config [name [value]]',
    summary: 'Show or set the machine and room settings (default resets one)',
    run: (args, context) => {
      const { config } = context;
      const [name = '', ...value] = args.trim().split(/\s+/).filter(Boolean);
      if (!name) {
        return [
          ...config.names.map((field) => `${field.padEnd(14)} ${config.describe(field)}`),
          `${'room'.padEnd(14)} ${config.room()}`,
        ].join('\n');
      }
      if (!config.names.includes(name)) {
        return `unknown setting '${name}'; try ${config.names.join(', ')}`;
      }
      if (!value.length) return `${name} = ${config.describe(name)}`;
      return config.set(name, value.join(' '));
    },
  },
  c: {
    usage: '#c <text>',
    summary: 'Send a message into the joined Supabase room',
    run: (args, context) => {
      const text = args.trim();
      if (!text) return 'usage: #c <text>';
      return context.channel.send(text);
    },
  },
  reload: {
    usage: '#reload',
    summary: 'Reload the page (the guest is shut down cleanly first)',
    run: (_args, context) => {
      context.notify('reloading');
      context.reload();
    },
  },
  reset: {
    usage: '#reset',
    summary: 'Wipe the guest disk and boot a fresh system (asks first)',
    run: (_args, context) => {
      context.reset();
    },
  },
  tts: {
    usage: '#tts [text]',
    summary: 'Read text out loud, or the screen when no text is given',
    run: (args, context) => {
      const said = speak(args || context.screen(), context.ttsSpeed());
      if (said === 'empty') return 'nothing to read out';
      if (said === 'unsupported') return 'this browser has no speech synthesis';
    },
  },
  mcp: {
    usage: '#mcp [call|tools]',
    summary: 'Call the browser tools the Chrome extension serves',
    run: (args, context) => {
      const client = context.mcp;
      if (!client) return 'the browser tools ship with the Chrome extension; this page has none';

      const line = args.trim();
      if (!line) {
        return [
          '#mcp tools                        list the tools',
          '#mcp call <tool> [json]           call one with its arguments',
          '#mcp {"method":"…","params":{…}}  send any JSON-RPC request',
          'in the guest: append a line to /mnt/host/mcp/req, read /mnt/host/mcp/res',
        ].join('\n');
      }

      const words = line.split(/\s+/);
      let method: string;
      let params: Record<string, unknown> = {};
      if (words[0] === 'tools') {
        method = 'tools/list';
      } else if (words[0] === 'call') {
        const name = words[1];
        if (!name) return 'usage: #mcp call <tool> [json]';
        const json = words.slice(2).join(' ');
        const parsed = json ? parseJson(json) : {};
        if (typeof parsed !== 'object' || parsed === null) {
          return `the arguments are not a JSON object: ${json}`;
        }
        method = 'tools/call';
        params = { name, arguments: parsed };
      } else if (line.startsWith('{')) {
        const message = parseJson(line);
        if (typeof message !== 'object' || message === null) return '#mcp expects a JSON object';
        const sent = message as { method?: unknown; params?: unknown };
        if (typeof sent.method !== 'string' || !sent.method) return 'the message needs a method';
        method = sent.method;
        params =
          typeof sent.params === 'object' && sent.params !== null
            ? (sent.params as Record<string, unknown>)
            : {};
      } else {
        return `unknown #mcp form '${words[0]}'; try #mcp`;
      }

      return client.request(method, params).then((reply) => describeReply(method, reply));
    },
  },
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A reply as one block of terminal text: a diff-free summary, not raw JSON. */
function describeReply(method: string, reply: AgentReply): string {
  if (reply.error) return `error ${reply.error.code}: ${reply.error.message}`;
  const result = reply.result as
    | { tools?: Array<{ name: string; description?: string }>; content?: Array<{ text?: string }>; isError?: boolean }
    | undefined;
  if (method === 'tools/list') {
    const tools = result?.tools ?? [];
    if (tools.length === 0) return 'the server offers no tools';
    return tools.map((tool) => tool.name).join(' · ');
  }
  if (method === 'tools/call') {
    const body = (result?.content ?? []).map((part) => part.text ?? '').join('\n');
    return result?.isError ? `the tool failed: ${body}` : body || 'the tool returned nothing';
  }
  return JSON.stringify(reply.result ?? null);
}

/** Terminal columns a code point covers: East Asian wide forms and emoji take two. */
function columnsOf(char: string): number {
  const cp = char.codePointAt(0)!;
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd);
  return wide ? 2 : 1;
}

export class LocalInput {
  /** What we forwarded to the guest since the last newline. */
  private typed = '';
  /** The local line being edited, or null when keystrokes go to the guest. */
  private buffer: string | null = null;

  constructor(private readonly provide: () => LocalCommandContext) {}

  /** The current context: the page updates it on every render. */
  private get context(): LocalCommandContext {
    return this.provide();
  }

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
        // Erase the last code point, not code unit: CJK glyphs cover two
        // columns, so the echo must clear that many, and surrogate pairs
        // (emoji) must go as a whole.
        const chars = [...buffer];
        const last = chars.pop();
        if (last === undefined) return '';
        this.context.echo('\b \b'.repeat(columnsOf(last)));
        // Backspacing over the `#` leaves local mode; the guest saw nothing.
        if (chars.length <= PREFIX.length) this.buffer = null;
        else this.buffer = chars.join('');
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
    if (typeof result === 'string') {
      if (result) this.print(result);
    } else if (result) {
      // A command that talks to the network prints its answer when it has one.
      void result.then((line) => {
        if (typeof line === 'string' && line) this.print(line);
      });
    }
  }

  private print(text: string): void {
    this.context.echo(`${text.replace(/\n/g, '\r\n')}\r\n`);
  }
}
