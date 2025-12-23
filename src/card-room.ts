import { DurableObject } from 'cloudflare:workers';

interface TldrawRecord {
  id: string;
  typeName: string;
  [key: string]: unknown;
}

interface ClientMessage {
  type: 'init' | 'update' | 'presence' | 'ping';
  records?: TldrawRecord[];
  clientId?: string;
  cursor?: { x: number; y: number };
  name?: string;
}

interface ServerMessage {
  type: 'init' | 'update' | 'presence' | 'pong' | 'client-joined' | 'client-left';
  records?: TldrawRecord[];
  clientId?: string;
  clients?: { id: string; name: string; cursor?: { x: number; y: number } }[];
}

export class CardRoom extends DurableObject {
  private sessions: Map<WebSocket, { id: string; name: string; cursor?: { x: number; y: number } }> = new Map();
  private records: Map<string, TldrawRecord> = new Map();
  private initialized = false;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);

    // Load persisted state
    this.ctx.blockConcurrencyWhile(async () => {
      const stored = await this.ctx.storage.get<TldrawRecord[]>('records');
      if (stored) {
        for (const record of stored) {
          this.records.set(record.id, record);
        }
      }
      this.initialized = true;
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Handle state request
    if (url.pathname === '/state') {
      const records = Array.from(this.records.values());
      return new Response(JSON.stringify({ records }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Handle WebSocket upgrade
    const upgradeHeader = request.headers.get('Upgrade');
    if (upgradeHeader !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const clientId = crypto.randomUUID();
    const clientName = `Artist ${this.sessions.size + 1}`;

    this.sessions.set(server, { id: clientId, name: clientName });

    server.accept();

    // Send initial state to new client
    const initMessage: ServerMessage = {
      type: 'init',
      records: Array.from(this.records.values()),
      clientId,
      clients: Array.from(this.sessions.values()).map(s => ({
        id: s.id,
        name: s.name,
        cursor: s.cursor,
      })),
    };
    server.send(JSON.stringify(initMessage));

    // Notify others of new client
    this.broadcast({
      type: 'client-joined',
      clientId,
      clients: Array.from(this.sessions.values()).map(s => ({
        id: s.id,
        name: s.name,
        cursor: s.cursor,
      })),
    }, server);

    server.addEventListener('message', async (event) => {
      try {
        const message: ClientMessage = JSON.parse(event.data as string);
        await this.handleMessage(server, message);
      } catch (error) {
        console.error('Error handling message:', error);
      }
    });

    server.addEventListener('close', () => {
      const session = this.sessions.get(server);
      this.sessions.delete(server);

      if (session) {
        this.broadcast({
          type: 'client-left',
          clientId: session.id,
          clients: Array.from(this.sessions.values()).map(s => ({
            id: s.id,
            name: s.name,
            cursor: s.cursor,
          })),
        });
      }
    });

    server.addEventListener('error', () => {
      this.sessions.delete(server);
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleMessage(sender: WebSocket, message: ClientMessage) {
    const session = this.sessions.get(sender);
    if (!session) return;

    switch (message.type) {
      case 'update':
        if (message.records) {
          // Update local state
          for (const record of message.records) {
            if (record.typeName === 'deleted') {
              this.records.delete(record.id);
            } else {
              this.records.set(record.id, record);
            }
          }

          // Persist to storage (debounced in practice, but for simplicity)
          await this.ctx.storage.put('records', Array.from(this.records.values()));

          // Broadcast to all other clients
          this.broadcast({
            type: 'update',
            records: message.records,
            clientId: session.id,
          }, sender);
        }
        break;

      case 'presence':
        if (message.cursor) {
          session.cursor = message.cursor;
          if (message.name) {
            session.name = message.name;
          }

          this.broadcast({
            type: 'presence',
            clientId: session.id,
            clients: [{ id: session.id, name: session.name, cursor: session.cursor }],
          }, sender);
        }
        break;

      case 'ping':
        sender.send(JSON.stringify({ type: 'pong' }));
        break;
    }
  }

  private broadcast(message: ServerMessage, exclude?: WebSocket) {
    const data = JSON.stringify(message);
    for (const [ws] of this.sessions) {
      if (ws !== exclude) {
        try {
          ws.send(data);
        } catch {
          // Client disconnected, will be cleaned up
        }
      }
    }
  }
}
