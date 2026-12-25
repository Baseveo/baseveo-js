/**
 * Row changes and channels of `baseveo-realtime`, over one WebSocket under `/realtime/v1`. The
 * server sends a change only to subscribers whose role may read the row, as for a rest
 * request; channels carry broadcasts and presence (see `realtime-channel.ts`).
 * @module
 */
import { z } from 'zod';

import {
  BaseveoError,
  detailsFrom,
  type ErrorDetails,
  type Result,
  type RequestOptions,
} from './http.js';
import {
  channelError,
  channelMessageSchemas,
  RealtimeChannel,
  type ChannelHandle,
  type ChannelLink,
  type ChannelOptions,
} from './realtime-channel.js';

/** Kinds of change a subscription can ask for; `*` is all of them. */
export type RealtimeEvent = 'INSERT' | 'UPDATE' | 'DELETE' | '*';

/** What to listen to. */
export interface SubscribeOptions {
  table: string;
  /** `*` by default. */
  event?: RealtimeEvent;
  /** Keeps the rows whose column equals a value, written `column=eq.value`. */
  filter?: string;
}

/**
 * One committed change. `record` is the row as the subscriber can read it now, null for a
 * delete; `old_record` holds only the old primary key, when the change removed or replaced it.
 */
export interface Change<Row> {
  table: string;
  event: 'INSERT' | 'UPDATE' | 'DELETE';
  record: Row | null;
  old_record: Record<string, unknown> | null;
  commit_timestamp: string;
}

/**
 * News about a subscription: accepted by the server, refused or failed, or `missed` when changes
 * may have been lost, after a reconnection for example, and the data should be read again.
 */
export type SubscriptionStatus =
  { status: 'subscribed' } | { status: 'missed' } | { status: 'error'; error: BaseveoError };

/** Receives a subscription's changes and news. */
export interface SubscriptionCallbacks<Row> {
  onChange: (change: Change<Row>) => void;
  onStatus?: (status: SubscriptionStatus) => void;
}

/** Stops a subscription. */
export interface Subscription {
  unsubscribe(): void;
}

/** What the client needs from the auth client: the current token and its changes. */
export interface TokenSource {
  accessToken(options?: RequestOptions): Promise<Result<string | undefined>>;
  onAuthStateChange(listener: () => void): () => void;
}

/** Called by a socket as it opens, receives text and closes. */
export interface SocketHandlers {
  open(): void;
  message(data: string): void;
  close(): void;
}

/** The part of a WebSocket the client uses. */
export interface RealtimeSocket {
  send(data: string): void;
  close(): void;
}

/**
 * Opens a socket to `url` and sets `headers` on its handshake. They carry the API key, which is
 * then left out of the URL. Needed outside a browser, for example with the `ws`
 * package; in a browser, the global `WebSocket` is used by default.
 */
export type OpenSocket = (
  url: string,
  handlers: SocketHandlers,
  headers: Record<string, string>,
) => RealtimeSocket;

const firstRetryMilliseconds = 1_000;
const longestRetryMilliseconds = 30_000;

const serverMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('subscribed'), id: z.string() }),
  z.object({ type: z.literal('unsubscribed'), id: z.string() }),
  z.object({ type: z.literal('authenticated') }),
  z.object({ type: z.literal('pong') }),
  z.object({
    type: z.literal('error'),
    id: z.string().optional(),
    ref: z.string().optional(),
    code: z.string(),
    message: z.string(),
  }),
  ...channelMessageSchemas,
  z.object({
    type: z.literal('change'),
    id: z.string(),
    table: z.string(),
    event: z.enum(['INSERT', 'UPDATE', 'DELETE']),
    record: z.record(z.string(), z.unknown()).nullable(),
    old_record: z.record(z.string(), z.unknown()).nullable(),
    commit_timestamp: z.string(),
  }),
]);

type ChangeMessage = Extract<z.output<typeof serverMessageSchema>, { type: 'change' }>;

interface Active {
  options: SubscribeOptions;
  deliver: (message: ChangeMessage) => void;
  report: (status: SubscriptionStatus) => void;
}

/** Opens a WebSocket on the first subscription or channel and closes it after the last one. */
export class RealtimeClient {
  readonly #auth: TokenSource;
  /** Opens a socket that carries the API key, or undefined when none can carry it safely. */
  readonly #openKeyedSocket: ((handlers: SocketHandlers) => RealtimeSocket) | undefined;
  readonly #subscriptions = new Map<string, Active>();
  readonly #channels = new Map<string, ChannelHandle>();
  readonly #channelLink: ChannelLink = {
    send: (message) => {
      if (!this.#open) {
        return false;
      }
      this.#send(message);
      return true;
    },
    attach: (id, handle) => {
      this.#channels.set(id, handle);
      if (this.#socket === undefined) {
        this.#connect();
      } else if (this.#open && this.#signedIn) {
        handle.join();
      }
    },
    detach: (id) => {
      if (this.#channels.delete(id)) {
        this.#closeIfUnused();
      }
    },
  };
  #nextID = 0;
  #socket: RealtimeSocket | undefined;
  #open = false;
  #retryMilliseconds = firstRetryMilliseconds;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #stopFollowingAuth: (() => void) | undefined;
  #reconnecting = false;
  /** Whether the token went out on the open socket, so joins come after it. */
  #signedIn = false;

  /**
   * @param openSocket Opens a socket that sets headers; without it, the global `WebSocket`, in a
   *   browser only.
   * @param inBrowser Whether the client runs in a browser, where only the anon key may be.
   */
  constructor(
    url: string,
    apiKey: string,
    auth: TokenSource,
    openSocket?: OpenSocket,
    inBrowser: boolean = runsInBrowser(),
  ) {
    this.#auth = auth;
    const socketURL = `${url.replace(/^http/, 'ws')}/realtime/v1/websocket`;
    // Proxy and CDN logs record URLs, and the two keys are opaque strings the client cannot tell
    // apart. So the key goes in a header whenever the socket can set one. Only the browser's
    // WebSocket cannot, and a browser only ever holds the public anon key.
    if (openSocket !== undefined) {
      this.#openKeyedSocket = (handlers) => openSocket(socketURL, handlers, { apikey: apiKey });
    } else if (inBrowser) {
      const keyedURL = `${socketURL}?apikey=${encodeURIComponent(apiKey)}`;
      this.#openKeyedSocket = (handlers) => openWebSocket(keyedURL, handlers);
    }
  }

  /** Listens to the changes of a table. Rows are plain objects unless a zod schema is given. */
  subscribe(
    options: SubscribeOptions,
    callbacks: SubscriptionCallbacks<Record<string, unknown>>,
  ): Subscription;
  subscribe<Row>(
    options: SubscribeOptions,
    callbacks: SubscriptionCallbacks<Row>,
    rowSchema: z.ZodType<Row>,
  ): Subscription;
  subscribe<Row>(
    options: SubscribeOptions,
    callbacks: SubscriptionCallbacks<Row>,
    rowSchema?: z.ZodType<Row>,
  ): Subscription {
    this.#nextID += 1;
    const id = String(this.#nextID);
    const report = (status: SubscriptionStatus): void => callbacks.onStatus?.(status);
    this.#subscriptions.set(id, {
      options,
      report,
      deliver: (message) => {
        const record = parseRecord(message.record, rowSchema);
        if (record.error !== null) {
          report({ status: 'error', error: record.error });
          return;
        }
        callbacks.onChange({
          table: message.table,
          event: message.event,
          record: record.data,
          old_record: message.old_record,
          commit_timestamp: message.commit_timestamp,
        });
      },
    });
    if (this.#socket === undefined) {
      this.#connect();
    } else if (this.#open) {
      this.#sendSubscribe(id, options);
    }
    return {
      unsubscribe: () => {
        this.#unsubscribe(id);
      },
    };
  }

  /**
   * A channel named `topic`, for broadcasts and presence. Register listeners with `on`, then
   * join with `subscribe`.
   */
  channel(topic: string, options: ChannelOptions = {}): RealtimeChannel {
    this.#nextID += 1;
    return new RealtimeChannel(topic, String(this.#nextID), options, this.#channelLink);
  }

  /** Closes the connection and drops every subscription and channel. */
  disconnect(): void {
    this.#subscriptions.clear();
    const channels = [...this.#channels.values()];
    this.#channels.clear();
    for (const handle of channels) {
      handle.disconnected();
    }
    this.#close();
  }

  #unsubscribe(id: string): void {
    if (!this.#subscriptions.delete(id)) {
      return;
    }
    if (this.#inUse()) {
      if (this.#open) {
        this.#send({ type: 'unsubscribe', id });
      }
    } else {
      this.#close();
    }
  }

  #inUse(): boolean {
    return this.#subscriptions.size > 0 || this.#channels.size > 0;
  }

  #closeIfUnused(): void {
    if (!this.#inUse()) {
      this.#close();
    }
  }

  #connect(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const openKeyedSocket = this.#openKeyedSocket;
    if (openKeyedSocket === undefined) {
      // Later, so that a subscription or channel made in the same task fails too, and none
      // reports its status before subscribe has returned.
      queueMicrotask(() => {
        this.#failAll(
          new BaseveoError(
            0,
            'websocket_headers_required',
            'outside a browser, the API key may be the service_role key, which must not travel in the URL: pass createClient an openSocket that sets the apikey header, for example with the ws package',
          ),
        );
      });
      return;
    }
    this.#stopFollowingAuth ??= this.#auth.onAuthStateChange(() => void this.#sendToken());
    const socket = openKeyedSocket({
      open: () => void this.#start(socket),
      message: (data) => {
        this.#receive(data);
      },
      close: () => {
        this.#closed(socket);
      },
    });
    this.#socket = socket;
  }

  /** Signs the connection in, then sends every subscription, in that order. */
  async #start(socket: RealtimeSocket): Promise<void> {
    if (socket !== this.#socket) {
      return;
    }
    this.#open = true;
    this.#retryMilliseconds = firstRetryMilliseconds;
    if (!(await this.#sendToken())) {
      return;
    }
    this.#signedIn = true;
    if (this.#reconnecting) {
      this.#reconnecting = false;
      this.#reportAll({ status: 'missed' });
    }
    for (const [id, active] of this.#subscriptions) {
      this.#sendSubscribe(id, active.options);
    }
    for (const handle of this.#channels.values()) {
      handle.join();
    }
  }

  /**
   * Sends the signed-in user's token, or an empty one once signed out. When the token cannot be
   * renewed the connection is closed: it never goes on as anonymous instead. The client's `timeout`
   * is for calls: a slow renewal must not close the subscriptions. Returns false when the
   * connection that asked for the token is not the current one any more: the next one asks again.
   */
  async #sendToken(): Promise<boolean> {
    const socket = this.#socket;
    const token = await this.#auth.accessToken({ timeout: Infinity });
    if (socket !== this.#socket) {
      return false;
    }
    if (token.error !== null) {
      this.#failAll(token.error);
      return false;
    }
    if (this.#open) {
      this.#send({ type: 'auth', access_token: token.data ?? '' });
    }
    return true;
  }

  /** Fails every subscription and closes every channel, then the connection. */
  #failAll(error: BaseveoError): void {
    for (const active of this.#subscriptions.values()) {
      active.report({ status: 'error', error });
    }
    this.#subscriptions.clear();
    for (const handle of [...this.#channels.values()]) {
      handle.close(error);
    }
    this.#close();
  }

  #receive(data: string): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(data);
    } catch {
      this.#reportAll({
        status: 'error',
        error: new BaseveoError(0, 'invalid_response', 'realtime message is not JSON'),
      });
      return;
    }
    const parsed = serverMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      // A message type this version does not know yet is ignored.
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'joined':
      case 'left':
      case 'ack':
      case 'broadcast':
      case 'presence_state':
      case 'presence_diff':
        this.#channels.get(message.id)?.receive(message);
        return;
      case 'change':
        this.#subscriptions.get(message.id)?.deliver(message);
        return;
      case 'subscribed':
        this.#subscriptions.get(message.id)?.report({ status: 'subscribed' });
        return;
      case 'error':
        if (message.id !== undefined && this.#channels.has(message.id)) {
          this.#channels
            .get(message.id)
            ?.receive(channelError(decoded, { ...message, id: message.id }));
          return;
        }
        this.#receiveError(message.code, message.message, message.id, detailsFrom(decoded, false));
        return;
      default:
        return;
    }
  }

  #receiveError(code: string, text: string, id: string | undefined, details: ErrorDetails): void {
    if (code === 'token_expired') {
      // accessToken renews the session, and the new token restores the user's rights.
      void this.#sendToken();
      return;
    }
    if (code === 'invalid_token' && details.reason === 'session_ended') {
      // The session changed between the token and its check. A new connection asks for another
      // token, after the usual wait.
      this.#socket?.close();
      return;
    }
    if (code === 'changes_missed') {
      this.#reportAll({ status: 'missed' });
      return;
    }
    const error = new BaseveoError(0, code, text, details);
    if (id === undefined) {
      this.#reportAll({ status: 'error', error });
      return;
    }
    // A refused subscription is forgotten, so it is not sent again after a reconnection.
    this.#subscriptions.get(id)?.report({ status: 'error', error });
    this.#unsubscribeLocally(id);
  }

  #unsubscribeLocally(id: string): void {
    this.#subscriptions.delete(id);
    this.#closeIfUnused();
  }

  #closed(socket: RealtimeSocket): void {
    if (socket !== this.#socket) {
      return;
    }
    this.#socket = undefined;
    this.#open = false;
    this.#signedIn = false;
    for (const handle of this.#channels.values()) {
      handle.disconnected();
    }
    if (!this.#inUse()) {
      return;
    }
    this.#reconnecting = true;
    this.#retryTimer = setTimeout(() => {
      this.#connect();
    }, this.#retryMilliseconds);
    this.#retryMilliseconds = Math.min(this.#retryMilliseconds * 2, longestRetryMilliseconds);
  }

  #close(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#stopFollowingAuth?.();
    this.#stopFollowingAuth = undefined;
    const socket = this.#socket;
    this.#socket = undefined;
    this.#open = false;
    this.#signedIn = false;
    this.#reconnecting = false;
    socket?.close();
  }

  #sendSubscribe(id: string, options: SubscribeOptions): void {
    this.#send({
      type: 'subscribe',
      id,
      table: options.table,
      event: options.event ?? '*',
      ...(options.filter === undefined ? {} : { filter: options.filter }),
    });
  }

  #send(message: Record<string, unknown>): void {
    this.#socket?.send(JSON.stringify(message));
  }

  #reportAll(status: SubscriptionStatus): void {
    for (const active of this.#subscriptions.values()) {
      active.report(status);
    }
    if (status.status === 'error') {
      for (const handle of this.#channels.values()) {
        handle.report(status.error);
      }
    }
  }
}

function parseRecord<Row>(
  record: Record<string, unknown> | null,
  rowSchema: z.ZodType<Row> | undefined,
): Result<Row | null> {
  if (record === null || rowSchema === undefined) {
    // Without a schema, Row is Record<string, unknown> (see the overloads of subscribe).
    return { data: record as Row | null, error: null };
  }
  const parsed = rowSchema.safeParse(record);
  if (!parsed.success) {
    return {
      data: null,
      error: new BaseveoError(
        0,
        'invalid_response',
        `unexpected row: ${z.prettifyError(parsed.error)}`,
      ),
    };
  }
  return { data: parsed.data, error: null };
}

/**
 * Whether the code runs in a browser page or worker. Server runtimes (Node.js, Deno, Bun) have
 * neither global.
 */
function runsInBrowser(): boolean {
  return 'document' in globalThis || 'WorkerGlobalScope' in globalThis;
}

/** Opens a socket with the runtime's `WebSocket`, which sets no headers. */
function openWebSocket(url: string, handlers: SocketHandlers): RealtimeSocket {
  const socket = new WebSocket(url);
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
}
