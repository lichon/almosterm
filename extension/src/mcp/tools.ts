/**
 * The tools an agent gets, and nothing else: every one goes through `Control`
 * into the service worker, and everything it returns is text (`content` with
 * one `text` block). Screenshots and refs are the only indirections — refs
 * come from `snapshot` and are resolved in the page.
 *
 * Names are what a model chooses between, so they say the *intent* an agent has
 * (`open_url`, `read_page`) rather than the browser's vocabulary (`tab`,
 * `snapshot`), and every description repeats the words a request uses — open,
 * visit, browse, read, click, fill in. `title` is the same thing for clients
 * that display one.
 */
export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface ToolContext {
  /** Run a service-worker method (`tabs.list`, `page.call`, …). */
  call(method: string, args?: Record<string, unknown>): Promise<unknown>;
  /** Per-session scratch; `snapshot` keeps the previous tree per tab here. */
  readonly state: Map<string, unknown>;
  /** The transport that asked, for messages: `page`, `guest`, `room`. */
  readonly label: string;
}

export interface Tool {
  name: string;
  /** A short human label, for clients that show one. */
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<ToolResult>;
}

const tabIdSchema = { type: 'number', description: 'A tab id from `list_tabs` or `open_url`.' };

export const TOOLS: Tool[] = [
  {
    name: 'list_tabs',
    title: 'List open tabs',
    description:
      'List the browser tabs this extension can drive: id, title, URL, and which is active. ' +
      'Start here when you need to know what the user is looking at, or which tab to read.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(ctx) {
      const tabs = (await ctx.call('tabs.list')) as TabRow[];
      if (tabs.length === 0) return text('no tabs');
      return text(
        tabs
          .map((tab) => `${tab.id}\t${tab.active ? 'active' : '      '}\t${tab.url || '(no url)'}\t${tab.title || ''}`.trimEnd())
          .join('\n'),
      );
    },
  },
  {
    name: 'open_url',
    title: 'Open a URL',
    description:
      'Open a URL in a new browser tab and wait for it to load: use this to open, visit, browse or ' +
      'navigate to any http(s) page. Returns the tab id, the URL it landed on and the title. ' +
      "It is a real tab in the user's Chrome, so their cookies, sessions and logins apply — " +
      'read it with `snapshot` afterwards.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' }, active: { type: 'boolean', description: 'Default true.' } },
      required: ['url'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tab = (await ctx.call('tabs.create', {
        url: string(args, 'url'),
        active: args.active !== false,
      })) as TabRow;
      return text(`tab ${tab.id} — ${tab.url || '(no url)'}${tab.title ? ` — ${tab.title}` : ''}`);
    },
  },
  {
    name: 'open_extension_page',
    title: 'Open the extension page',
    description:
      "Open this extension's own page in Chrome — chrome://extensions/?id=… — in a new tab: the " +
      'details page with its settings, permissions, site access, keyboard shortcut and errors, and the ' +
      'buttons that reload or remove it. Use it to configure, manage or inspect almosterm itself. ' +
      'Chrome owns that page, so `snapshot` and `evaluate` cannot read it.',
    inputSchema: {
      type: 'object',
      properties: { active: { type: 'boolean', description: 'Default true.' } },
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tab = (await ctx.call('extension.page', { active: args.active !== false })) as TabRow;
      return text(`tab ${tab.id} — ${tab.url || '(no url)'}`);
    },
  },
  {
    name: 'close_tab',
    title: 'Close a tab',
    description:
      'Close a tab by id, e.g. one you opened with `open_url` and are done reading. ' +
      'Leaves the tab the user was on alone unless you name it.',
    inputSchema: { type: 'object', properties: { tabId: tabIdSchema }, required: ['tabId'], additionalProperties: false },
    async run(ctx, args) {
      const tabId = number(args, 'tabId');
      await ctx.call('tabs.remove', { tabId });
      ctx.state.delete(`snapshot:${tabId}`);
      return text(`closed tab ${tabId}`);
    },
  },
  {
    name: 'navigate',
    title: 'Go to a URL in a tab',
    description:
      'Point an existing tab at a URL and wait for it to load (use `open_url` for a new tab).',
    inputSchema: {
      type: 'object',
      properties: { tabId: tabIdSchema, url: { type: 'string' } },
      required: ['tabId', 'url'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tabId = number(args, 'tabId');
      const tab = (await ctx.call('tabs.navigate', { tabId, url: string(args, 'url') })) as TabRow & {
        status?: string;
      };
      ctx.state.delete(`snapshot:${tabId}`);
      return text(`tab ${tabId} — ${tab.url || '(no url)'} — ${tab.title || ''} — ${tab.status ?? 'unknown'}`);
    },
  },
  {
    name: 'snapshot',
    title: 'Read the page',
    description:
      "Read the page in a tab: its text and its controls, as an indented accessibility tree — " +
      '`role "name" [ref=N]` per node, `value="…"` for form fields. This is the page content ' +
      '(no screenshot needed), and the refs it mints are what `click` and `type` take. ' +
      'Pass `diff: true` to get only the lines that changed since the last snapshot of this tab.',
    inputSchema: {
      type: 'object',
      properties: { tabId: tabIdSchema, diff: { type: 'boolean', description: 'Default false: the whole tree.' } },
      required: ['tabId'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tabId = number(args, 'tabId');
      const tree = String((await ctx.call('page.call', { tabId, kind: 'snapshot', args: {} })) ?? '');
      const key = `snapshot:${tabId}`;
      const before = ctx.state.get(key);
      ctx.state.set(key, tree);
      if (args.diff !== true || typeof before !== 'string') return text(tree);
      return text(diffLines(before, tree));
    },
  },
  {
    name: 'click',
    title: 'Click an element',
    description:
      'Click the button, link, checkbox or other control a `snapshot` gave a ref to. ' +
      'Take a snapshot afterwards to see what it changed.',
    inputSchema: {
      type: 'object',
      properties: { tabId: tabIdSchema, ref: { type: 'number' } },
      required: ['tabId', 'ref'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tabId = number(args, 'tabId');
      const outcome = String(
        (await ctx.call('page.call', { tabId, kind: 'click', args: { ref: number(args, 'ref') } })) ?? '',
      );
      return text(outcome);
    },
  },
  {
    name: 'type',
    title: 'Fill in a field',
    description:
      'Type text into the input or textarea a `snapshot` gave a ref to (replacing what is there); ' +
      '`submit: true` submits its form, which is how a search box is driven.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: tabIdSchema,
        ref: { type: 'number' },
        text: { type: 'string' },
        submit: { type: 'boolean', description: 'Default false.' },
      },
      required: ['tabId', 'ref', 'text'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tabId = number(args, 'tabId');
      const outcome = String(
        (await ctx.call('page.call', {
          tabId,
          kind: 'type',
          args: { ref: number(args, 'ref'), text: string(args, 'text'), submit: args.submit === true },
        })) ?? '',
      );
      return text(outcome);
    },
  },
  {
    name: 'evaluate',
    title: 'Run JavaScript in the page',
    description:
      "Evaluate a JavaScript expression in the page and return its JSON value. It runs in the page's own " +
      'world, so a strict Content-Security-Policy can refuse it. Prefer snapshot/click/type.',
    inputSchema: {
      type: 'object',
      properties: { tabId: tabIdSchema, expression: { type: 'string' } },
      required: ['tabId', 'expression'],
      additionalProperties: false,
    },
    async run(ctx, args) {
      const tabId = number(args, 'tabId');
      const value = String(
        (await ctx.call('page.call', {
          tabId,
          kind: 'evaluate',
          args: { expression: string(args, 'expression') },
        })) ?? 'undefined',
      );
      return text(value);
    },
  },
];

interface TabRow {
  id?: number;
  title?: string;
  url?: string;
  active?: boolean;
}

function number(args: Record<string, unknown>, name: string): number {
  const value = args[name];
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${name} must be a number`);
  return value;
}

function string(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || value === '') throw new Error(`${name} must be a non-empty string`);
  return value;
}

export function text(body: string): ToolResult {
  return { content: [{ type: 'text', text: body }] };
}

export function failure(message: string): ToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** What changed between two snapshot trees: `+` added, `-` gone, in order. */
function diffLines(before: string, after: string): string {
  const previous = new Set(before.split('\n'));
  const next = new Set(after.split('\n'));
  const gone = [...previous].filter((line) => !next.has(line));
  const added = [...next].filter((line) => !previous.has(line));
  if (gone.length === 0 && added.length === 0) return '(no changes)';
  return [...gone.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)].join('\n');
}

/** `TOOLS` is the whole registry; the core looks one up by name. */
export function toolNamed(name: string): Tool | undefined {
  return TOOLS.find((tool) => tool.name === name);
}