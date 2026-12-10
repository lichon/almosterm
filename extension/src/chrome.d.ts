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
    function sendMessage(message: unknown): Promise<{ ok?: true; error?: string } | undefined>;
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
}
