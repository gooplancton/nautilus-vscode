/**
 * Minimal fake of the opencode v2 server, following the published OpenAPI
 * contract for the routes Nautilus uses: /api/info, sessions, prompt,
 * synthetic, the SSE event stream and the client-MCP WebSocket. It records
 * requests and lets tests act as opencode's MCP client.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
}

export class FakeOpencode {
  readonly password = 'svc-secret';
  readonly requests: Recorded[] = [];
  readonly sessions = new Map<string, { id: string; title: string }>();
  readonly active = new Set<string>();
  failSynthetic = false;
  url = '';
  serviceFile = '';
  /** Query of the client-MCP WebSocket upgrade. */
  mcpQuery?: URLSearchParams;
  mcpAuth?: string;

  private server = http.createServer((req, res) => void this.handle(req, res));
  private wss = new WebSocketServer({ noServer: true });
  private sse = new Set<http.ServerResponse>();
  private socket?: WebSocket;
  private rpcId = 0;
  private pending = new Map<number, (msg: any) => void>();
  private connectedWaiters: (() => void)[] = [];

  async start(): Promise<void> {
    this.server.on('upgrade', (req, sock, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== '/api/experimental/client-mcp' || !this.authorized(req)) {
        sock.destroy();
        return;
      }
      this.mcpQuery = url.searchParams;
      this.mcpAuth = req.headers.authorization;
      this.wss.handleUpgrade(req, sock, head, (ws) => {
        this.socket = ws;
        ws.on('message', (data) => {
          const msg = JSON.parse(String(data));
          this.pending.get(msg.id)?.(msg);
          this.pending.delete(msg.id);
        });
        this.connectedWaiters.splice(0).forEach((f) => f());
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    const port = (this.server.address() as { port: number }).port;
    this.url = `http://127.0.0.1:${port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-oc-'));
    this.serviceFile = path.join(dir, 'service.json');
    fs.writeFileSync(this.serviceFile, JSON.stringify({ id: 'svc1', version: '2.4.3', url: this.url, pid: process.pid, password: this.password }));
  }

  async stop(): Promise<void> {
    this.endEvents();
    this.socket?.close();
    this.wss.close();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  // ------------------------------------------------------------ MCP client

  waitForMcp(): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    return new Promise((r) => this.connectedWaiters.push(r));
  }

  /** Send a JSON-RPC request to the extension's client-MCP server. */
  rpc(method: string, params?: unknown): Promise<any> {
    const id = ++this.rpcId;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.socket!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  /** Call a tool the way opencode does: the session id rides in _meta. */
  async callTool(name: string, args: unknown, sessionID?: string): Promise<{ text: string; isError?: boolean }> {
    const msg = await this.rpc('tools/call', {
      name,
      arguments: args,
      ...(sessionID ? { _meta: { 'ai.opencode/sessionID': sessionID } } : {}),
    });
    return { text: msg.result.content[0].text, isError: msg.result.isError };
  }

  // ---------------------------------------------------------------- events

  emit(type: string, data: unknown): void {
    const frame = `data: ${JSON.stringify({ id: `evt_${Date.now()}`, created: Date.now(), type, data })}\n\n`;
    for (const res of this.sse) {
      res.write(frame);
    }
  }

  get eventSubscribers(): number {
    return this.sse.size;
  }

  endEvents(): void {
    for (const res of this.sse) {
      res.end();
    }
    this.sse.clear();
  }

  synthetic(): Recorded[] {
    return this.requests.filter((r) => r.path.endsWith('/synthetic'));
  }

  // ------------------------------------------------------------------ http

  private authorized(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(c as Buffer);
    }
    const raw = Buffer.concat(chunks).toString();
    const rec: Recorded = { method: req.method!, path: url.pathname, query: url.searchParams, body: raw ? JSON.parse(raw) : undefined };
    this.requests.push(rec);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!this.authorized(req)) {
      return json(401, { _tag: 'UnauthorizedError' });
    }
    const info = (id: string, title: string) => ({
      id,
      projectID: 'prj_1',
      cost: 0,
      tokens: {},
      title,
      time: { created: 1, updated: 2 },
      location: { directory: '/ws' },
    });
    const m = /^\/api\/session\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname);

    if (req.method === 'GET' && url.pathname === '/api/info') {
      return json(200, { version: '2.4.3', pid: process.pid, hostname: null, urls: [this.url], paths: { tmp: os.tmpdir() } });
    }
    if (req.method === 'GET' && url.pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: 'evt_0', created: Date.now(), type: 'server.connected', data: {} })}\n\n`);
      this.sse.add(res);
      req.on('close', () => this.sse.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/mcp') {
      const dir = url.searchParams.get('location[directory]') ?? '/';
      return json(200, { location: { directory: dir }, data: this.socket ? [{ name: 'nautilus', status: { status: 'connected' } }] : [] });
    }
    if (req.method === 'GET' && url.pathname === '/api/session/active') {
      return json(200, { data: Object.fromEntries([...this.active].map((id) => [id, { type: 'running' }])) });
    }
    if (req.method === 'GET' && url.pathname === '/api/session') {
      return json(200, { data: [...this.sessions.values()].map((s) => info(s.id, s.title)), cursor: {} });
    }
    if (req.method === 'POST' && url.pathname === '/api/session') {
      const id = `ses_new${this.sessions.size + 1}`;
      this.sessions.set(id, { id, title: rec.body?.title ?? '' });
      return json(200, { data: info(id, rec.body?.title ?? '') });
    }
    if (m) {
      const [, id, action] = m;
      const s = this.sessions.get(id);
      if (!s) {
        return json(404, { _tag: 'SessionNotFound' });
      }
      if (req.method === 'GET' && !action) {
        return json(200, { data: info(s.id, s.title) });
      }
      if (req.method === 'POST' && action === 'synthetic') {
        if (this.failSynthetic) {
          return json(500, { _tag: 'InternalError' });
        }
        return json(200, {
          data: { id: `msg_${this.requests.length}`, sessionID: id, time: { created: Date.now() }, type: 'synthetic', payload: { text: rec.body.text }, delivery: rec.body.delivery ?? 'steer' },
        });
      }
      if (req.method === 'POST' && action === 'prompt') {
        return json(200, { data: { id: `msg_${this.requests.length}`, sessionID: id, time: { created: Date.now() }, type: 'user', payload: { text: rec.body.text } } });
      }
    }
    json(404, { _tag: 'NotFound' });
  }
}
