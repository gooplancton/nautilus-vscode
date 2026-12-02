/**
 * Bridge between a walkthrough and an opencode v2 session — the feedback loop:
 *
 *   agent (opencode session) ──tools (client-MCP, carries sessionID)──▶ VS Code
 *   VS Code ──learner events as synthetic messages──▶ agent's opencode session
 *   opencode event stream ──busy/idle──▶ panel ("your agent is reviewing…")
 *
 * Connection: discovers the shared local opencode service (registration file +
 * Basic auth, via @opencode/client/service) or uses an explicit URL, then
 * registers the Nautilus tools into opencode over the client-MCP WebSocket for
 * this workspace directory — no opencode.json needed.
 *
 * vscode-free: the extension wires it up, tests drive it against a fake server.
 */
import { OpenCode } from '@opencode/client';
import { connectClientMcp, ClientMcpConnection } from '@opencode/client/mcp';
import { Service } from '@opencode/client/service';
import WebSocket from 'ws';
import { StampedEvent } from '../core/events';
import { DEFAULT_POLICY, NotifyPolicy, formatEvent, tool as toolName } from '../core/notify';
import { McpHost, defineTools, invokeTool, toolJsonSchema } from '../core/tools';

export const CLIENT_MCP_NAME = 'nautilus';

type Client = ReturnType<typeof OpenCode.make>;

export interface BridgeOptions {
  /** Absolute workspace directory; scopes the tools and session lists. */
  directory: string;
  /** Explicit server URL; otherwise the shared local service is discovered. */
  url?: string;
  /** Basic-auth password for an explicit URL (username "opencode"). */
  password?: string;
  /** Registration file override (tests). */
  serviceFile?: string;
  policy?: () => NotifyPolicy;
  /** How often to retry discovery while disconnected. */
  retryMs?: number;
  log(message: string): void;
}

export type BridgeState = 'off' | 'searching' | 'connected';

export interface LinkedSession {
  id: string;
  title?: string;
  /** The agent is currently running in that session. */
  busy: boolean;
}

export interface SessionSummary {
  id: string;
  title?: string;
  updated?: number;
  busy: boolean;
}

export class OpencodeBridge {
  private client?: Client;
  private mcp?: ClientMcpConnection;
  private abort?: AbortController;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private _state: BridgeState = 'off';
  private _url?: string;
  private _version?: string;
  private _error?: string;
  private _link?: LinkedSession;
  private listeners = new Set<() => void>();

  constructor(
    private readonly host: McpHost,
    private readonly opts: BridgeOptions,
  ) {}

  // ----------------------------------------------------------------- status

  get state(): BridgeState {
    return this._state;
  }
  get url(): string | undefined {
    return this._url;
  }
  get version(): string | undefined {
    return this._version;
  }
  get error(): string | undefined {
    return this._error;
  }
  get link(): LinkedSession | undefined {
    return this._link;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  // -------------------------------------------------------------- lifecycle

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.host.session.events.setSink((ev) => this.accept(ev));
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.host.session.events.setSink(undefined);
    await this.disconnect();
    this._state = 'off';
    this.changed();
  }

  /** Try to connect now (e.g. after the user started opencode). */
  retry(): void {
    if (this._state !== 'connected' && !this.stopped) {
      clearTimeout(this.retryTimer);
      void this.connect();
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this._state = 'searching';
    this.changed();
    try {
      const endpoint = this.opts.url
        ? {
            url: this.opts.url,
            auth: this.opts.password ? { type: 'basic' as const, username: 'opencode', password: this.opts.password } : undefined,
          }
        : await Service.discover({ file: this.opts.serviceFile, version: (v) => v.startsWith('2.') });
      if (!endpoint) {
        throw new Error('no running opencode v2 service found');
      }
      const headers = Service.headers(endpoint);
      const client = OpenCode.make({ baseUrl: endpoint.url, headers });
      const info = await client.server.info();
      if (!info.version.startsWith('2.')) {
        throw new Error(`opencode ${info.version} is not v2`);
      }
      if (this.stopped) {
        return;
      }
      this.client = client;
      this._url = endpoint.url;
      this._version = info.version;
      this._error = undefined;
      this.mcp = connectClientMcp({
        url: endpoint.url,
        name: CLIENT_MCP_NAME,
        directory: this.opts.directory,
        headers,
        WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
        tools: defineTools(this.host)
          .filter((t) => !t.pollOnly) // events are pushed, no need to poll
          .map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: toolJsonSchema(t),
            handler: (args, ctx) => invokeTool(this.host, t, args, { sessionID: ctx.sessionID }),
          })),
      });
      this._state = 'connected';
      this.opts.log(`Connected to opencode ${info.version} at ${endpoint.url}; tools registered as ${toolName('*')} for ${this.opts.directory}`);
      await this.refreshBusy();
      this.changed();
      void this.watchEvents(client);
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== this._error) {
      this.opts.log(`opencode: ${msg}`);
    }
    this._error = msg;
    void this.disconnect();
    if (!this.stopped) {
      this._state = 'searching';
      this.retryTimer = setTimeout(() => void this.connect(), this.opts.retryMs ?? 10_000);
    }
    this.changed();
  }

  private async disconnect(): Promise<void> {
    this.abort?.abort();
    this.abort = undefined;
    const mcp = this.mcp;
    this.mcp = undefined;
    this.client = undefined;
    await mcp?.close().catch(() => undefined);
    if (this._link) {
      this._link.busy = false;
    }
  }

  /** Track the linked session's busy/idle state; a dead stream means a dead server. */
  private async watchEvents(client: Client): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    try {
      const events = client.event.subscribe({
        types: [
          'session.execution.started',
          'session.execution.succeeded',
          'session.execution.failed',
          'session.execution.interrupted',
          'session.idle',
          'session.renamed',
          'session.deleted',
        ],
        signal: abort.signal,
      });
      for await (const ev of events as AsyncIterable<{ type: string; data?: { sessionID?: string; title?: string } }>) {
        const id = ev.data?.sessionID;
        if (!this._link || id !== this._link.id) {
          continue;
        }
        switch (ev.type) {
          case 'session.execution.started':
            this._link.busy = true;
            break;
          case 'session.renamed':
            this._link.title = ev.data?.title ?? this._link.title;
            break;
          case 'session.deleted':
            this.opts.log(`Linked opencode session ${id} was deleted.`);
            this._link = undefined;
            break;
          default:
            this._link.busy = false;
        }
        this.changed();
      }
      if (!abort.signal.aborted) {
        throw new Error('event stream ended');
      }
    } catch (err) {
      if (!abort.signal.aborted && this.client === client) {
        this.fail(err);
      }
    }
  }

  private async refreshBusy(): Promise<void> {
    if (!this.client || !this._link) {
      return;
    }
    try {
      const active = await this.client.session.active();
      this._link.busy = !!active[this._link.id];
    } catch {
      // non-fatal
    }
  }

  // ---------------------------------------------------------------- linking

  /** Called for every tool call that carries an opencode session id. */
  agentCalled(sessionID: string, claim: boolean): void {
    if (this._link?.id === sessionID) {
      return;
    }
    if (claim || !this._link) {
      void this.setLink(sessionID);
    }
  }

  /**
   * Link the walkthrough to a session (undefined unlinks). With `announce`,
   * tells the agent (as inbox context) what the learner has open.
   */
  async setLink(sessionID: string | undefined, opts: { announce?: boolean } = {}): Promise<void> {
    if (!sessionID) {
      this._link = undefined;
      this.changed();
      return;
    }
    this._link = { id: sessionID, busy: false };
    this.changed();
    if (!this.client) {
      return; // re-validated when we connect
    }
    try {
      const info = await this.client.session.get({ sessionID });
      if (this._link?.id === sessionID) {
        this._link.title = info.title;
      }
    } catch (err) {
      this.opts.log(`Could not read opencode session ${sessionID}: ${String(err)}`);
    }
    await this.refreshBusy();
    this.changed();
    const wt = this.host.session.walkthrough;
    if (opts.announce && wt) {
      await this.send(sessionID, {
        text: `[Nautilus] The learner linked the walkthrough "${wt.title}"${this.host.session.filePath ? ` (${this.host.session.filePath})` : ''} in VS Code to this session. They are on step ${this.host.session.index + 1}/${wt.steps.length}. Their answers, exercise submissions and questions will arrive here as messages; respond with the nautilus_* tools (${toolName('get_state')} shows where they are).`,
        description: `Nautilus: linked "${wt.title}"`,
        resume: false,
      });
    }
  }

  /** Root sessions in this workspace directory, newest first. */
  async listSessions(limit = 25): Promise<SessionSummary[]> {
    const client = this.requireClient();
    const [list, active] = await Promise.all([
      client.session.list({ directory: this.opts.directory, parentID: null, limit, order: 'desc' }),
      client.session.active().catch(() => ({}) as Record<string, unknown>),
    ]);
    return list.data.map((s) => ({ id: s.id, title: s.title, updated: s.time?.updated ?? s.time?.created, busy: !!active[s.id] }));
  }

  /** Start a new tutoring session for the loaded walkthrough and link it. */
  async createTutorSession(): Promise<SessionSummary> {
    const client = this.requireClient();
    const wt = this.host.session.walkthrough;
    const title = wt ? `Tutor: ${wt.title}` : 'Nautilus tutor';
    const created = await client.session.create({ location: { directory: this.opts.directory }, title });
    await this.setLink(created.id);
    const where = wt
      ? `the walkthrough "${wt.title}"${this.host.session.filePath ? ` (${this.host.session.filePath})` : ''}, which is open in their VS Code and linked to this session`
      : 'their codebase; no walkthrough is open yet (use the nautilus-walkthrough skill to create one, or present ad-hoc blocks)';
    await client.session.prompt({
      sessionID: created.id,
      text: `Tutor me through ${where}. My answers, exercise submissions and questions from the VS Code panel will arrive in this session as [Nautilus] messages; respond to them with the nautilus_* tools. Start by calling ${toolName('get_state')}, then greet me in one or two sentences.`,
    });
    return { id: created.id, title, busy: true };
  }

  // --------------------------------------------------------------- delivery

  /** Event sink: take ownership of events we can push to the linked session. */
  private accept(ev: StampedEvent): boolean {
    const link = this._link;
    if (!this.client || !link) {
      return false; // falls back to the wait_for_event queue
    }
    const s = this.host.session;
    const msg = formatEvent(ev, this.opts.policy?.() ?? DEFAULT_POLICY, (id) => s.walkthrough?.steps.find((st) => st.id === id)?.title);
    if (!msg) {
      return false;
    }
    void this.send(link.id, msg, ev).catch(() => undefined);
    return true;
  }

  private async send(
    sessionID: string,
    msg: { text: string; description: string; resume: boolean },
    ev?: StampedEvent,
  ): Promise<void> {
    try {
      await this.requireClient().session.synthetic({
        sessionID,
        text: msg.text,
        description: msg.description,
        delivery: 'queue',
        resume: msg.resume,
        metadata: { nautilus: { event: ev?.type ?? 'link', seq: ev?.seq ?? null } },
      });
      if (msg.resume && this._link?.id === sessionID) {
        this._link.busy = true; // optimistic; corrected by the event stream
        this.changed();
      }
    } catch (err) {
      this.opts.log(`Failed to deliver ${ev?.type ?? 'message'} to opencode session ${sessionID}: ${String(err)}`);
      if (ev) {
        this.host.session.events.requeue(ev);
      }
      this._error = `delivery failed: ${err instanceof Error ? err.message : String(err)}`;
      this.changed();
      throw err;
    }
  }

  private requireClient(): Client {
    if (!this.client) {
      throw new Error('Not connected to opencode.');
    }
    return this.client;
  }
}
