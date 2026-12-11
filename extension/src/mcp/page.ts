/**
 * What runs in the page itself. `chrome.scripting.executeScript` serializes
 * the function by its source, so this body must be self-contained: no imports,
 * no module-level helpers, nothing from the enclosing scope.
 *
 * `snapshot` mints refs and keeps the elements in a global of the isolated
 * world, which is stable across injections into the same frame — that is what
 * makes `click`/`type` able to take a ref from an earlier call.
 */
export function pageCall(kind: string, args: Record<string, unknown>): string {
  interface Scratch {
    refs: Map<number, Element>;
    /** The reverse map: an element keeps its ref across snapshots. */
    ids: WeakMap<Element, number>;
    next: number;
    /** Mints TrustedScripts on pages that enforce Trusted Types. */
    script?: ScriptMaker;
  }
  interface ScriptMaker {
    createScript(source: string): unknown;
  }
  interface TrustedTypes {
    createPolicy(name: string, rules: { createScript: (source: string) => string }): ScriptMaker;
  }
  const store = globalThis as unknown as { __almostermMcp?: Scratch };
  const scratch: Scratch = (store.__almostermMcp ??= { refs: new Map(), ids: new WeakMap(), next: 1 });

  /** A ref the model has already seen keeps its number, so diffs stay readable. */
  function refFor(el: Element): number {
    const known = scratch.ids.get(el);
    if (known !== undefined) return known;
    if (scratch.refs.size > 2000) {
      for (const [ref, element] of scratch.refs) if (!element.isConnected) scratch.refs.delete(ref);
    }
    const ref = scratch.next++;
    scratch.ids.set(el, ref);
    scratch.refs.set(ref, el);
    return ref;
  }

  const CLICKABLE =
    'a,button,input,select,textarea,summary,label,[role],[onclick],[tabindex],[contenteditable=""],[contenteditable="true"]';
  const SKIP = new Set(['script', 'style', 'link', 'meta', 'noscript', 'template', 'head']);
  const LANDMARK = new Set(['main', 'nav', 'header', 'footer', 'aside', 'article', 'section', 'form', 'table', 'dialog']);
  const IMPLICIT: Record<string, string> = {
    a: 'link',
    button: 'button',
    select: 'combobox',
    textarea: 'textbox',
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    h4: 'heading',
    h5: 'heading',
    h6: 'heading',
    img: 'image',
    ul: 'list',
    ol: 'list',
    li: 'listitem',
    p: 'paragraph',
    nav: 'navigation',
    main: 'main',
    header: 'banner',
    footer: 'contentinfo',
    aside: 'complementary',
    article: 'article',
    section: 'region',
    form: 'form',
    table: 'table',
    tr: 'row',
    td: 'cell',
    th: 'columnheader',
    dialog: 'dialog',
    label: 'label',
  };
  const MAX_NODES = 500;
  const MAX_TEXT = 120;

  function roleOf(el: Element): string {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button';
      if (type === 'search') return 'searchbox';
      return 'textbox';
    }
    return IMPLICIT[tag] || tag;
  }

  function nameOf(el: Element): string {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.replace(/\s+/g, ' ').trim();
    const ids = el.getAttribute('aria-labelledby');
    if (ids) {
      const named = ids
        .split(/\s+/)
        .map((id) => el.ownerDocument.getElementById(id)?.textContent || '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (named) return named;
    }
    for (const attribute of ['alt', 'placeholder', 'title']) {
      const value = el.getAttribute(attribute);
      if (value) return value.replace(/\s+/g, ' ').trim();
    }
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function stateOf(el: Element): string {
    const parts: string[] = [];
    if (el instanceof HTMLInputElement) {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') parts.push(el.checked ? 'checked' : 'unchecked');
      else if (el.value) parts.push(`value=${quote(el.value)}`);
      if (type !== 'text' && type !== 'search') parts.push(`type=${type}`);
    } else if (el instanceof HTMLTextAreaElement) {
      if (el.value) parts.push(`value=${quote(el.value)}`);
    } else if (el instanceof HTMLSelectElement) {
      parts.push(`value=${quote(el.value)}`);
    } else if (el instanceof HTMLAnchorElement) {
      const href = el.getAttribute('href');
      if (href) parts.push(`href=${quote(href)}`);
    }
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (el.getAttribute('aria-expanded') === 'true') parts.push('expanded');
    if (el.getAttribute('aria-checked') === 'true') parts.push('checked');
    return parts.length ? ` ${parts.join(' ')}` : '';
  }

  function quote(text: string): string {
    const flat = text.replace(/\s+/g, ' ');
    return `"${flat.length > 60 ? `${flat.slice(0, 60)}…` : flat}"`;
  }

  function visible(el: Element): boolean {
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    // A container with a zero box can still show its positioned children.
    if (el.childElementCount > 0) return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  function snapshot(): string {
    const lines: string[] = [];
    const seen = new Set<Element>();

    function walk(el: Element, depth: number): void {
      if (lines.length >= MAX_NODES || seen.has(el)) return;
      const tag = el.tagName.toLowerCase();
      if (SKIP.has(tag) || !visible(el)) return;
      seen.add(el);

      const children = Array.from(el.children);
      const interactive = el.matches(CLICKABLE);
      const label = nameOf(el);
      const named = interactive || el.hasAttribute('role') || LANDMARK.has(tag);

      if (!named && children.length === 0) {
        if (label) lines.push(`${'  '.repeat(depth)}text ${quote(label.slice(0, MAX_TEXT))}`);
        return;
      }

      if (named) {
        const ref = interactive ? refFor(el) : 0;
        const name = label.length > MAX_TEXT ? `${label.slice(0, MAX_TEXT)}…` : label;
        lines.push(
          `${'  '.repeat(depth)}${roleOf(el)}${name ? ` ${quote(name)}` : ''}${ref ? ` [ref=${ref}]` : ''}${stateOf(el)}`,
        );
      }

      // A button whose label already carries its children's text needs no walk.
      if (named && interactive && el.querySelector(CLICKABLE) === null) return;
      for (const child of children) walk(child, named ? depth + 1 : depth);
    }

    if (document.body) walk(document.body, 0);
    const where = `${document.location.href} — ${document.title}`;
    const more = lines.length >= MAX_NODES ? '\n… (truncated)' : '';
    return `${where}\n${lines.join('\n')}${more}`;
  }

  function elementFor(ref: unknown): HTMLElement {
    const id = Number(ref);
    const el = scratch.refs.get(id);
    if (!el) throw new Error(`no element for ref ${String(ref)}; take a new snapshot`);
    if (!el.isConnected) {
      scratch.refs.delete(id);
      throw new Error(`ref ${id} is gone; take a new snapshot`);
    }
    return el as HTMLElement;
  }

  function describeOf(el: HTMLElement): string {
    const name = nameOf(el);
    return `${roleOf(el)}${name ? ` ${quote(name.length > 60 ? `${name.slice(0, 60)}…` : name)}` : ''}`;
  }

  function click(ref: unknown): string {
    const el = elementFor(ref);
    el.scrollIntoView({ block: 'center', inline: 'center' });
    el.focus({ preventScroll: true });
    el.click();
    return `clicked ${describeOf(el)}`;
  }

  function type(args: Record<string, unknown>): string {
    const el = elementFor(args.ref);
    const value = String(args.text ?? '');
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.focus({ preventScroll: true });
      // React and friends read the native setter, so set through the prototype.
      const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (args.submit === true) {
        const form = el.form;
        if (form) form.requestSubmit();
        else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }
      return `typed into ${describeOf(el)}${args.submit === true ? ' and submitted' : ''}`;
    }
    // By tag name: `HTMLSelectElement` is not assignable to `HTMLElement` in
    // lib.dom (its own `remove()` overload), and the label helper wants one.
    if (el.tagName === 'SELECT') {
      (el as unknown as HTMLSelectElement).value = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return `selected ${quote(value)} in ${describeOf(el)}`;
    }
    if (el.isContentEditable) {
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return `typed into ${describeOf(el)}`;
    }
    throw new Error(`${describeOf(el)} takes no text`);
  }

  /**
   * `require-trusted-types-for 'script'` takes a script only as a TrustedScript,
   * so a policy we own mints one. A page whose `trusted-types` list rules new
   * policies out leaves the raw string, and evaluating it fails with the page's
   * own complaint.
   */
  function trustedScript(source: string): string {
    const types = (globalThis as unknown as { trustedTypes?: TrustedTypes }).trustedTypes;
    if (!types) return source;
    try {
      const maker = (scratch.script ??= types.createPolicy('almosterm-mcp', { createScript: (text) => text }));
      return maker.createScript(source) as string;
    } catch {
      return source;
    }
  }

  function evaluate(expression: unknown): string {
    const source = String(expression ?? '');
    // Indirect eval keeps our own scope out of the expression, and it still
    // takes a TrustedScript — the Function constructor does not (Chrome bug).
    const run = (code: string): unknown => (0, eval)(trustedScript(code));
    try {
      return json(run(`(${source}\n)`));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw new Error(messageOf(error));
      // A statement rather than an expression: run it for its effect.
      try {
        return json(run(source));
      } catch (inner) {
        throw new Error(messageOf(inner));
      }
    }
  }

  function json(value: unknown): string {
    if (value === undefined) return 'undefined';
    try {
      const encoded = JSON.stringify(value);
      return encoded === undefined ? String(value) : encoded;
    } catch {
      return String(value);
    }
  }

  function messageOf(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    if (error instanceof EvalError || /unsafe-eval|CSP/i.test(text)) {
      return `the page's Content-Security-Policy refused evaluation (${text})`;
    }
    if (/TrustedScript|TrustedString|Trusted Types/i.test(text)) {
      return `the page's Trusted Types policy refused evaluation (${text})`;
    }
    return text;
  }

  switch (kind) {
    case 'snapshot':
      return snapshot();
    case 'click':
      return click(args.ref);
    case 'type':
      return type(args);
    case 'evaluate':
      return evaluate(args.expression);
    default:
      throw new Error(`unknown page call ${kind}`);
  }
}