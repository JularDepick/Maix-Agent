import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { loadConfig } from './core/config.js';
import { logger } from './core/logger.js';
import { eventBus } from './core/event-bus.js';
import { MemoryStore } from './agent/memory.js';
import { ToolRegistry } from './tools/registry.js';
import { ProviderRegistry } from './provider/registry.js';
import { Agent } from './agent/agent.js';
import { MonitorServer } from './monitor/ws.js';
import { AgentEvent, Session } from './core/types.js';

interface PendingApproval {
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WsMessage {
  type: string;
  input?: string;
  name?: string;
  mode?: string;
  session?: Session;
  requestId?: string;
  approved?: boolean;
}

const APPROVAL_TIMEOUT = 60000;

export class BackendServer {
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private agent!: Agent;
  private memory!: MemoryStore;
  private tools: ToolRegistry;
  private monitor!: MonitorServer;
  private pendingApprovals: Map<string, PendingApproval> = new Map();
  private wsClients: Set<WebSocket> = new Set();

  constructor(
    private port: number,
    private host: string,
    private wsPort: number
  ) {
    this.tools = new ToolRegistry();
    this.httpServer = http.createServer((req, res) => {
      this.handleHttp(req, res).catch((error) => {
        logger.error('HTTP handler error:', error);
        this.sendJson(res, 500, { error: (error as Error).message });
      });
    });
    this.wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });
  }

  private buildAgent(config: ReturnType<typeof loadConfig>): Agent {
    const providerRegistry = ProviderRegistry.fromConfig(config);
    const provider = providerRegistry.getDefault();
    const agent = new Agent({
      provider,
      memory: this.memory,
      tools: this.tools,
      workingDir: process.cwd(),
    });
    return agent;
  }

  async start(): Promise<void> {
    const config = loadConfig();
    logger.setLevel(config.logLevel);

    this.memory = new MemoryStore(config.dbPath);
    this.monitor = new MonitorServer(eventBus, this.wsPort);
    this.agent = this.buildAgent(config);

    await this.memory.init();
    await this.agent.init();

    if (this.wsPort > 0 && config.wsPort > 0) {
      await this.monitor.start();
    }

    this.wss.on('connection', (ws: WebSocket) => {
      this.wsClients.add(ws);
      logger.info(`Backend WS client connected (total: ${this.wsClients.size})`);

      ws.on('message', (data: Buffer) => {
        this.handleWsMessage(ws, data).catch((error) => {
          logger.error('WS handler error:', error);
        });
      });

      ws.on('close', () => {
        this.wsClients.delete(ws);
        logger.info(`Backend WS client disconnected (total: ${this.wsClients.size})`);
      });

      ws.on('error', (error: Error) => {
        logger.error('Backend WS client error:', error);
        this.wsClients.delete(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, this.host, () => {
        logger.info(`Backend server listening on http://${this.host}:${this.port}`);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingApprovals.clear();

    for (const client of this.wsClients) {
      client.close();
    }
    this.wsClients.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.httpServer.close(() => {
          this.monitor.stop();
          this.memory.close();
          resolve();
        });
      });
    });
    logger.info('Backend server stopped');
  }

  private async *runAgentStream(input: string, approvalMode: 'ws' | 'deny'): AsyncGenerator<AgentEvent> {
    const generator = this.agent.run(input);
    let next = generator.next();

    while (true) {
      const { done, value } = await next;
      if (done) return;

      if (value.type === 'tool_approval' && value.toolCall && value.requestId) {
        yield { ...value, approved: false };
        const approved = approvalMode === 'deny'
          ? false
          : await this.waitApproval(value.requestId);
        next = generator.next({
          type: 'tool_approval',
          toolCall: value.toolCall,
          approved,
        });
      } else {
        this.forwardToMonitor(value);
        yield value;
        next = generator.next();
      }
    }
  }

  private forwardToMonitor(event: AgentEvent): void {
    switch (event.type) {
      case 'text':
        eventBus.emit('agent:message', { agentId: this.agent.getId(), content: event.content || '' });
        break;
      case 'tool_call':
        eventBus.emit('agent:tool_call', { agentId: this.agent.getId(), toolCall: event.toolCall! });
        break;
      case 'tool_result':
        eventBus.emit('agent:tool_result', { agentId: this.agent.getId(), toolResult: event.toolResult! });
        break;
      case 'error':
        eventBus.emit('agent:error', { agentId: this.agent.getId(), error: event.error || '' });
        break;
      case 'done':
        eventBus.emit('agent:done', { agentId: this.agent.getId(), usage: event.usage });
        break;
      default:
        break;
    }
  }

  private waitApproval(requestId: string): Promise<boolean> {
    if (this.wsClients.size === 0) return Promise.resolve(false);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingApprovals.delete(requestId);
        logger.warn(`Tool approval timed out: ${requestId}`);
        resolve(false);
      }, APPROVAL_TIMEOUT);
      this.pendingApprovals.set(requestId, { resolve, timer });
    });
  }

  private async handleWsMessage(ws: WebSocket, data: Buffer): Promise<void> {
    let message: WsMessage;
    try {
      message = JSON.parse(data.toString()) as WsMessage;
    } catch (error) {
      logger.error('Invalid WS message:', error);
      return;
    }

    switch (message.type) {
      case 'chat':
        await this.streamChatToWs(ws, message.input || '');
        break;
      case 'approve': {
        const pending = message.requestId ? this.pendingApprovals.get(message.requestId) : undefined;
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingApprovals.delete(message.requestId!);
          pending.resolve(message.approved === true);
        }
        break;
      }
      case 'get_current_session': {
        const session = this.agent.getSessionManager().getCurrentSession();
        this.sendWs(ws, { type: 'text', content: JSON.stringify(session || null) });
        break;
      }
      case 'list_sessions': {
        this.sendWs(ws, { type: 'text', content: JSON.stringify(this.agent.getSessionManager().listSessions()) });
        break;
      }
      case 'create_session': {
        const session = this.agent.getSessionManager().createSession(message.name);
        this.sendWs(ws, { type: 'text', content: JSON.stringify(session) });
        break;
      }
      case 'clear_messages':
        this.agent.getSessionManager().clearMessages();
        this.sendWs(ws, { type: 'text', content: 'ok' });
        break;
      case 'get_model':
        this.sendWs(ws, { type: 'text', content: this.agent.getProvider().getModel() });
        break;
      case 'auto_approve_tool':
        if (message.name) {
          this.tools.autoApproveTool(message.name);
        }
        this.sendWs(ws, { type: 'text', content: 'ok' });
        break;
      case 'get_mode': {
        const mode = this.agent.getModeManager().getCurrentMode();
        this.sendWs(ws, { type: 'text', content: mode });
        break;
      }
      case 'switch_mode':
        if (message.mode && ['plan', 'agent', 'yolo'].includes(message.mode)) {
          this.agent.getModeManager().switchMode(message.mode as 'plan' | 'agent' | 'yolo');
        }
        this.sendWs(ws, { type: 'text', content: 'ok' });
        break;
      case 'save_session':
        if (message.session) {
          this.memory.saveSession(message.session);
        }
        this.sendWs(ws, { type: 'text', content: 'ok' });
        break;
      default:
        logger.warn(`Unknown WS message type: ${message.type}`);
    }
  }

  private async streamChatToWs(ws: WebSocket, input: string): Promise<void> {
    for await (const event of this.runAgentStream(input, 'ws')) {
      this.sendWs(ws, event);
      if (event.type === 'done') break;
    }
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/healthz') {
      this.sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (method === 'POST' && pathname === '/api/chat') {
      const body = await this.readBody(req);
      const input = (body as { input?: string })?.input || '';
      await this.handleChatSse(res, input);
      return;
    }

    if (method === 'GET' && pathname === '/api/sessions/current') {
      const session = this.agent.getSessionManager().getCurrentSession();
      this.sendJson(res, session ? 200 : 404, session || { error: 'no active session' });
      return;
    }

    if (method === 'GET' && pathname === '/api/sessions') {
      this.sendJson(res, 200, this.agent.getSessionManager().listSessions());
      return;
    }

    if (method === 'POST' && pathname === '/api/sessions') {
      const body = await this.readBody(req);
      const name = (body as { name?: string })?.name;
      const session = this.agent.getSessionManager().createSession(name);
      this.sendJson(res, 200, session);
      return;
    }

    if (method === 'DELETE' && pathname === '/api/sessions/current/messages') {
      this.agent.getSessionManager().clearMessages();
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/provider/model') {
      this.sendJson(res, 200, { model: this.agent.getProvider().getModel() });
      return;
    }

    if (method === 'POST' && pathname === '/api/tools/auto-approve') {
      const body = await this.readBody(req);
      const name = (body as { name?: string })?.name;
      if (name) {
        this.tools.autoApproveTool(name);
      }
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/mode/current') {
      this.sendJson(res, 200, { mode: this.agent.getModeManager().getCurrentMode() });
      return;
    }

    if (method === 'POST' && pathname === '/api/mode/switch') {
      const body = await this.readBody(req);
      const mode = (body as { mode?: string })?.mode;
      if (mode && ['plan', 'agent', 'yolo'].includes(mode)) {
        this.agent.getModeManager().switchMode(mode as 'plan' | 'agent' | 'yolo');
      }
      this.sendJson(res, 200, { ok: true });
      return;
    }

    const saveMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/save$/);
    if (method === 'POST' && saveMatch) {
      const session = await this.readBody(req) as Session;
      if (session && session.id) {
        this.memory.saveSession(session);
      }
      this.sendJson(res, 200, { ok: true });
      return;
    }

    this.sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  }

  private async handleChatSse(res: http.ServerResponse, input: string): Promise<void> {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    try {
      for await (const event of this.runAgentStream(input, 'deny')) {
        if (event.type === 'tool_approval') continue;
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'done') break;
      }
    } catch (error) {
      logger.error('SSE stream error:', error);
      res.write(`data: ${JSON.stringify({ type: 'error', error: (error as Error).message })}\n\n`);
    }
    res.end();
  }

  private readBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
        if (body.length > 1024 * 1024) {
          req.destroy();
          reject(new Error('Request body too large'));
        }
      });
      req.on('end', () => {
        if (!body.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(new Error(`Invalid JSON body: ${(error as Error).message}`));
        }
      });
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown): void {
    const payload = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private sendWs(ws: WebSocket, message: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(message));
      } catch (error) {
        logger.error('Failed to send WS message:', error);
      }
    }
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  logger.setLevel(config.logLevel);

  const rawPort = parseInt(process.env.MAIX_AGENT_SERVER_PORT || '8080', 10);
  const port = Number.isNaN(rawPort) ? 8080 : rawPort;
  const host = process.env.MAIX_AGENT_SERVER_HOST || '127.0.0.1';

  const server = new BackendServer(port, host, config.wsPort);
  await server.start();

  logger.info('Backend solo server started');
}

main().catch((error) => {
  logger.error('Failed to start backend server:', error);
  process.exit(1);
});