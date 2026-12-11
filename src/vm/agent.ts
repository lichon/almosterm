/**
 * The browser tools' server, as a view holds it. The server itself lives in
 * whichever context owns the guest (the extension's offscreen document), so a
 * page that has none says so — `#mcp` is the way a view asks.
 */
export interface AgentReply {
  id?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface AgentClient {
  /** One JSON-RPC request; resolves with the reply, error and all. */
  request(method: string, params?: Record<string, unknown>): Promise<AgentReply>;
}