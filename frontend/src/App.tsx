import { useEffect, useState, useCallback, useRef } from 'react';
import { Tldraw, Editor, TLRecord, createTLStore, defaultShapeUtils } from 'tldraw';

interface Collaborator {
  id: string;
  name: string;
  cursor?: { x: number; y: number };
  color: string;
}

interface ServerMessage {
  type: 'init' | 'update' | 'presence' | 'pong' | 'client-joined' | 'client-left';
  records?: TLRecord[];
  clientId?: string;
  clients?: { id: string; name: string; cursor?: { x: number; y: number } }[];
}

const COLORS = [
  '#f43f5e', '#ec4899', '#d946ef', '#a855f7', '#8b5cf6',
  '#6366f1', '#3b82f6', '#0ea5e9', '#14b8a6', '#22c55e',
  '#84cc16', '#eab308', '#f97316', '#ef4444',
];

function getColorForClient(clientId: string): string {
  let hash = 0;
  for (let i = 0; i < clientId.length; i++) {
    hash = ((hash << 5) - hash) + clientId.charCodeAt(i);
    hash = hash & hash;
  }
  return COLORS[Math.abs(hash) % COLORS.length];
}

export default function App() {
  const [connected, setConnected] = useState(false);
  const [collaborators, setCollaborators] = useState<Map<string, Collaborator>>(new Map());
  const [myClientId, setMyClientId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const wsRef = useRef<WebSocket | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const isRemoteUpdate = useRef(false);
  const pendingUpdates = useRef<TLRecord[]>([]);
  const updateTimeout = useRef<number | null>(null);

  // Connect to WebSocket
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/api/room`);
    wsRef.current = ws;

    ws.onopen = () => {
      setConnected(true);
      console.log('Connected to collaboration server');
    };

    ws.onclose = () => {
      setConnected(false);
      console.log('Disconnected from collaboration server');
    };

    ws.onerror = (error) => {
      console.error('WebSocket error:', error);
    };

    ws.onmessage = (event) => {
      try {
        const message: ServerMessage = JSON.parse(event.data);
        handleServerMessage(message);
      } catch (error) {
        console.error('Error parsing message:', error);
      }
    };

    // Ping to keep connection alive
    const pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 30000);

    return () => {
      clearInterval(pingInterval);
      ws.close();
    };
  }, []);

  const handleServerMessage = useCallback((message: ServerMessage) => {
    switch (message.type) {
      case 'init':
        setMyClientId(message.clientId || null);
        setLoading(false);

        // Update collaborators
        if (message.clients) {
          const newCollabs = new Map<string, Collaborator>();
          for (const client of message.clients) {
            if (client.id !== message.clientId) {
              newCollabs.set(client.id, {
                ...client,
                color: getColorForClient(client.id),
              });
            }
          }
          setCollaborators(newCollabs);
        }

        // Load initial records into editor
        if (message.records && editorRef.current) {
          isRemoteUpdate.current = true;
          const editor = editorRef.current;
          editor.store.mergeRemoteChanges(() => {
            for (const record of message.records!) {
              if (record.typeName !== 'deleted') {
                editor.store.put([record]);
              }
            }
          });
          isRemoteUpdate.current = false;
        }
        break;

      case 'update':
        if (message.records && editorRef.current) {
          isRemoteUpdate.current = true;
          const editor = editorRef.current;
          editor.store.mergeRemoteChanges(() => {
            for (const record of message.records!) {
              if (record.typeName === 'deleted') {
                try {
                  editor.store.remove([record.id as any]);
                } catch { /* ignore */ }
              } else {
                editor.store.put([record]);
              }
            }
          });
          isRemoteUpdate.current = false;
        }
        break;

      case 'presence':
        if (message.clients) {
          setCollaborators(prev => {
            const next = new Map(prev);
            for (const client of message.clients!) {
              if (client.id !== myClientId) {
                next.set(client.id, {
                  ...client,
                  color: getColorForClient(client.id),
                });
              }
            }
            return next;
          });
        }
        break;

      case 'client-joined':
      case 'client-left':
        if (message.clients) {
          const newCollabs = new Map<string, Collaborator>();
          for (const client of message.clients) {
            if (client.id !== myClientId) {
              newCollabs.set(client.id, {
                ...client,
                color: getColorForClient(client.id),
              });
            }
          }
          setCollaborators(newCollabs);
        }
        break;
    }
  }, [myClientId]);

  // Send batched updates
  const sendUpdates = useCallback((records: TLRecord[]) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: 'update',
        records,
      }));
    }
  }, []);

  // Queue update for batching
  const queueUpdate = useCallback((record: TLRecord) => {
    pendingUpdates.current.push(record);

    if (updateTimeout.current) {
      clearTimeout(updateTimeout.current);
    }

    updateTimeout.current = window.setTimeout(() => {
      if (pendingUpdates.current.length > 0) {
        sendUpdates(pendingUpdates.current);
        pendingUpdates.current = [];
      }
    }, 50);
  }, [sendUpdates]);

  // Handle editor mount
  const handleMount = useCallback((editor: Editor) => {
    editorRef.current = editor;

    // Listen for changes
    editor.store.listen((entry) => {
      if (isRemoteUpdate.current) return;

      const { changes } = entry;

      // Handle added records
      for (const record of Object.values(changes.added)) {
        // Skip document and page records - only sync shapes
        if (['document', 'page', 'instance', 'instance_page_state', 'pointer', 'camera'].includes(record.typeName)) {
          continue;
        }
        queueUpdate(record);
      }

      // Handle updated records
      for (const [, to] of Object.values(changes.updated)) {
        if (['document', 'page', 'instance', 'instance_page_state', 'pointer', 'camera'].includes(to.typeName)) {
          continue;
        }
        queueUpdate(to);
      }

      // Handle deleted records
      for (const record of Object.values(changes.removed)) {
        if (['document', 'page', 'instance', 'instance_page_state', 'pointer', 'camera'].includes(record.typeName)) {
          continue;
        }
        queueUpdate({ id: record.id, typeName: 'deleted' } as any);
      }
    });

    // Track cursor position for presence
    const handlePointerMove = (e: PointerEvent) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        const point = editor.screenToPage({ x: e.clientX, y: e.clientY });
        wsRef.current.send(JSON.stringify({
          type: 'presence',
          cursor: { x: point.x, y: point.y },
        }));
      }
    };

    const container = document.querySelector('.tldraw-container');
    container?.addEventListener('pointermove', handlePointerMove);

    return () => {
      container?.removeEventListener('pointermove', handlePointerMove);
    };
  }, [queueUpdate]);

  if (loading) {
    return (
      <div className="app-container">
        <div className="loading-container">
          <div className="loading-spinner"></div>
          <div className="loading-text">Connecting to the oat fields...</div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-container">
      <header className="header">
        <div className="header-title">
          <span className="oat-emoji">🌾</span>
          <div>
            <h1>A Card for Pat!</h1>
            <span className="header-subtitle">From the Oat Fan Club</span>
          </div>
        </div>
        <div className="collaborators">
          <div className="connection-status">
            <div className={`status-dot ${connected ? 'connected' : ''}`}></div>
            {connected ? 'Live' : 'Connecting...'}
          </div>
          <div className="collaborator-count">
            {collaborators.size + 1} artist{collaborators.size !== 0 ? 's' : ''} online
          </div>
        </div>
      </header>
      <div className="canvas-container">
        <div className="tldraw-container">
          <Tldraw onMount={handleMount} />
        </div>
        {/* Render collaborator cursors */}
        {Array.from(collaborators.values()).map((collab) =>
          collab.cursor && editorRef.current ? (
            <CollaboratorCursor
              key={collab.id}
              collaborator={collab}
              editor={editorRef.current}
            />
          ) : null
        )}
      </div>
    </div>
  );
}

function CollaboratorCursor({
  collaborator,
  editor
}: {
  collaborator: Collaborator;
  editor: Editor;
}) {
  const screenPoint = editor.pageToScreen(collaborator.cursor!);

  return (
    <div
      className="collaborator-cursor"
      style={{
        transform: `translate(${screenPoint.x}px, ${screenPoint.y}px)`,
        color: collaborator.color,
      }}
    >
      <div className="cursor-pointer" style={{ borderTopColor: collaborator.color }}></div>
      <div className="cursor-label" style={{ background: collaborator.color }}>
        {collaborator.name}
      </div>
    </div>
  );
}
