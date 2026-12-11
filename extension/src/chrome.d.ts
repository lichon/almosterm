/** The extension APIs this build uses (Chrome injected globals). */
declare namespace chrome {
  namespace runtime {
    interface Port {
      readonly name: string;
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: {
        addListener(listener: (message: unknown) => void): void;
        removeListener(listener: (message: unknown) => void): void;
      };
      onDisconnect: {
        addListener(listener: () => void): void;
        removeListener(listener: () => void): void;
      };
    }
    function connect(info: { name?: string }): Port;
    /** This extension's id: its pages are `chrome-extension://<id>/…`. */
    const id: string;
    /** A reply from another extension context; each handler answers its own shape. */
    function sendMessage(message: unknown): Promise<
      { ok?: boolean; error?: string; focused?: boolean; value?: unknown; [key: string]: unknown } | undefined
    >;
    const onConnect: {
      addListener(listener: (port: Port) => void): void;
    };
    const onMessage: {
      addListener(
        listener: (message: unknown, sender: unknown, respond: (response?: unknown) => void) => void,
      ): void;
      removeListener(
        listener: (message: unknown, sender: unknown, respond: (response?: unknown) => void) => void,
      ): void;
    };
  }

  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
      active: boolean;
      windowId: number;
      /** `loading` or `complete`. */
      status?: string;
    }
    function query(info: { active?: boolean; lastFocusedWindow?: boolean; currentWindow?: boolean }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function create(props: { url?: string; active?: boolean }): Promise<Tab>;
    function update(tabId: number, props: { url?: string; active?: boolean }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    const onActivated: {
      addListener(listener: (info: { tabId: number; windowId: number }) => void): void;
    };
    const onUpdated: {
      addListener(listener: (tabId: number, change: { status?: string; url?: string }, tab: Tab) => void): void;
    };
  }

  namespace scripting {
    interface InjectionResult {
      result?: unknown;
      frameId?: number;
    }
    function executeScript(injection: {
      target: { tabId: number };
      // Self-contained: Chrome ships the function's source to the page.
      func: (...args: never[]) => unknown;
      args?: unknown[];
      world?: 'ISOLATED' | 'MAIN';
    }): Promise<InjectionResult[]>;
  }

  namespace sidePanel {
    function setPanelBehavior(behavior: { openPanelOnActionClick?: boolean }): Promise<void>;
    function open(options: { windowId?: number }): Promise<void>;
  }

  namespace offscreen {
    function hasDocument(): Promise<boolean>;
    function createDocument(document: {
      url: string;
      reasons: string[];
      justification: string;
    }): Promise<void>;
  }

  namespace windows {
    const WINDOW_ID_NONE: number;
    const WINDOW_ID_CURRENT: number;
    function getLastFocused(): Promise<{ id?: number }>;
    const onFocusChanged: {
      addListener(listener: (windowId: number) => void): void;
    };
  }

  namespace commands {
    const onCommand: {
      addListener(listener: (command: string) => void): void;
    };
  }
}