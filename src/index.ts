import { Hono } from 'hono';
import { cors } from 'hono/cors';

export { CardRoom } from './card-room';

type Bindings = {
  CARD_ROOM: DurableObjectNamespace;
};

const app = new Hono<{ Bindings: Bindings }>();

app.use('*', cors());

// WebSocket endpoint for real-time collaboration
app.get('/api/room', async (c) => {
  const upgradeHeader = c.req.header('Upgrade');
  if (upgradeHeader !== 'websocket') {
    return c.text('Expected WebSocket', 426);
  }

  // Single room for the one card
  const id = c.env.CARD_ROOM.idFromName('pats-greeting-card');
  const room = c.env.CARD_ROOM.get(id);

  return room.fetch(c.req.raw);
});

// Get current card state (for initial load)
app.get('/api/state', async (c) => {
  const id = c.env.CARD_ROOM.idFromName('pats-greeting-card');
  const room = c.env.CARD_ROOM.get(id);

  const response = await room.fetch(new Request('http://internal/state'));
  return response;
});

export default app;
