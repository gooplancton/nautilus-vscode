/**
 * Streamable-HTTP MCP server embedded in the extension, for any MCP client
 * (Claude Code, Copilot, Cursor, opencode via config…). Stateless, bound to
 * 127.0.0.1. opencode v2 users don't need it: the extension registers the same
 * tools directly with opencode (src/opencode/bridge.ts).
 */
import * as http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { AGENT_PROTOCOL } from './guide';
import { McpHost, defineTools, invokeTool } from './tools';

export type { McpHost } from './tools';

export const SERVER_NAME = 'nautilus';
export const SERVER_VERSION = '0.2.0';
/** opencode puts the calling session id in the tool call's `_meta`. */
export const OPENCODE_SESSION_META = 'ai.opencode/sessionID';

export interface McpServerOptions {
  port: number;
  host?: string;
  /** If set, clients must send `Authorization: Bearer <token>`. */
  token?: string;
}

export interface RunningMcpServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export function createMcp(host: McpHost): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: AGENT_PROTOCOL, capabilities: { tools: {} } },
  );
  for (const tool of defineTools(host)) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.input, annotations: tool.annotations },
      async (args: unknown, extra: { signal: AbortSignal; _meta?: Record<string, unknown> }) => {
        const meta = extra._meta?.[OPENCODE_SESSION_META];
        return invokeTool(host, tool, args, { signal: extra.signal, sessionID: typeof meta === 'string' ? meta : undefined });
      },
    );
  }
  return server;
}

export async function startMcpServer(host: McpHost, opts: McpServerOptions): Promise<RunningMcpServer> {
  const bind = opts.host ?? '127.0.0.1';

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: SERVER_NAME, version: SERVER_VERSION, loaded: !!host.session.walkthrough }));
        return;
      }
      if (url.pathname !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      // Stateless: a fresh server + transport per request. All state lives in the Session.
      const mcp = createMcp(host);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts: [`127.0.0.1:${port()}`, `localhost:${port()}`, '127.0.0.1', 'localhost'],
      });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      host.log(`MCP request failed: ${String(err)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      }
    }
  });
  // Long-polls must not be cut by Node's default request timeouts.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;

  const port = () => (httpServer.address() as { port: number } | null)?.port ?? opts.port;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port, bind, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  return {
    port: port(),
    url: `http://${bind}:${port()}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      }),
  };
}
