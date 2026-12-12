/**
 * An `openSocket` for tests that run in Node.js, built on its own WebSocket so the suite needs
 * no extra package.
 * @module
 */
import type { OpenSocket } from '../realtime.js';

/**
 * Node's WebSocket (undici) takes handshake headers in a non-standard second argument that the
 * DOM types do not declare.
 */
type WebSocketWithHeaders = new (
  url: string,
  init: { headers: Record<string, string> },
) => WebSocket;

/** Opens a socket with Node's WebSocket, setting the headers on the handshake. */
export const openNodeSocket: OpenSocket = (url, handlers, headers) => {
  const NodeWebSocket = WebSocket as unknown as WebSocketWithHeaders;
  const socket = new NodeWebSocket(url, { headers });
  socket.addEventListener('open', () => {
    handlers.open();
  });
  socket.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (typeof event.data === 'string') {
      handlers.message(event.data);
    }
  });
  socket.addEventListener('close', () => {
    handlers.close();
  });
  return {
    send: (data) => {
      socket.send(data);
    },
    close: () => {
      socket.close();
    },
  };
};
