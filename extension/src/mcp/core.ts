/**
 * MCP over any transport: JSON-RPC 2.0 with the four methods a tool server
 * needs (`initialize`, `tools/list`, `tools/call`, `ping`). Hand-rolled because
 * the SDK's transports are stdio and HTTP, and none of them is a Chrome port.
 *
 * A session is one peer. The offscreen document owns it, so whoever asks —
 * an extension page over a port, the guest's `mcp-chrome` process, later a
 * room member — gets its own session, its own scratch state and its own
 * `allow` list. Tools never touch `chrome.*` directly: they call `Control`,
 * which is a message into the service worker.
 */
import { TOOLS, toolNamed, type ToolContext, type ToolResult } from './tools';

export const SERVER = { name: 'almosterm', version: '0.3.0' } as const;

/** Newest first; a client asking for one of these gets it back verbatim. */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = [
  'You can drive the Chrome browser the user is working in: open and close tabs,',
  'read pages, click and type, all in their own browser session (cookies, logins',
  'and all). This is not a web fetcher — `open_url` loads the live page in a real',
  'tab, so use it (and `snapshot` to read the result) whenever the page needs to',
  'render, needs the session, or has controls to operate.',
  'Call `snapshot` before acting: it returns the page as an indented tree of',
  '`role "name" [ref=N]` lines, and `click`/`type` take those refs.',
  'A ref is only good for the current document state — after a navigation or a',
  're-render, take a new snapshot instead of reusing old refs.',
].join(' ');

/** How a tool reaches the service worker (a message, in practice). */
export interface Control {
  call(method: string, args?: Record<string, unknown>): Promise<unknown>;
}

export interface SessionOptions {
  /** Where the peer is, for error messages: `page`, `guest`, `room`. */
  label: string;
  control: Control;
  /** Write one JSON-RPC message back to the peer. */
  send(message: unknown): void;
  /** The tools this transport may run; every tool when absent. */
  allow?: readonly string[];
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class McpSession {
  private readonly allow: Set<string> | null;
  private readonly state = new Map<string, unknown>();
  private closed = false;

  constructor(private readonly options: SessionOptions) {
    this.allow = options.allow ? new Set(options.allow) : null;
  }

  /** One incoming message, as JSON or as text carrying it. */
  receive(raw: unknown): void {
    if (this.closed) return;
    const message = typeof raw === 'string' ? parse(raw) : raw;
    if (!isRecord(message) || message.jsonrpc !== '2.0') {
      this.write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'not a JSON-RPC 2.0 message' } });
      return;
    }

    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : '';
    const params = isRecord(message.params) ? message.params : {};
    // Notifications (`notifications/initialized`, `notifications/cancelled`)
    // have no id and no reply; there is nothing to cancel here yet.
    if (id === undefined || id === null) return;

    this.dispatch(method, params).then(
      (result) => this.write({ jsonrpc: '2.0', id, result }),
      (error: unknown) => {
        const code = error instanceof RpcError ? error.code : -32603;
        this.write({ jsonrpc: '2.0', id, error: { code, message: describe(error) } });
      },
    );
  }

  close(): void {
    this.closed = true;
    this.state.clear();
  }

  private write(message: unknown): void {
    if (this.closed) return;
    try {
      this.options.send(message);
    } catch {
      // The peer is gone; its next message will fail to arrive anyway.
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER,
          instructions: INSTRUCTIONS,
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return {
          tools: this.tools().map(({ name, title, description, inputSchema }) => ({
            name,
            title,
            description,
            inputSchema,
          })),
        };
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const tool = toolNamed(name);
        if (!tool) throw new RpcError(-32602, `no tool named ${name}`);
        if (this.allow && !this.allow.has(name)) {
          throw new RpcError(-32602, `${name} is not available over ${this.options.label}`);
        }
        const args = isRecord(params.arguments) ? params.arguments : {};
        return await tool.run(this.context(), args);
      }
      default:
        throw new RpcError(-32601, `unknown method ${method}`);
    }
  }

  private tools() {
    if (!this.allow) return TOOLS;
    return TOOLS.filter((tool) => this.allow?.has(tool.name));
  }

  private context(): ToolContext {
    return {
      call: (method, args) => this.options.control.call(method, args),
      state: this.state,
      label: this.options.label,
    };
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type { ToolResult };