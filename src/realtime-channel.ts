/**
 * Channels of `baseveo-realtime` (decision 0020): broadcasts between the clients of a channel,
 * and the presence each client shares while it stays. A private channel is opened by the row
 * level security policies of `realtime.messages`.
 * @module
 */
import { z } from 'zod';

import {
  BaseveoError,
  detailsFrom,
  failure,
  success,
  type ErrorDetails,
  type Result,
} from './http.js';

/** How to join a channel. */
export interface ChannelOptions {
  /** Lets only the callers the policies of `realtime.messages` accept in. False by default. */
  private?: boolean;
  /** Also delivers this client's own broadcasts to it. False by default. */
  self?: boolean;
  /** Makes `send` wait until the server has delivered the broadcast. False by default. */
  ack?: boolean;
  /** Groups this client's presence across connections, a user ID for example; random by default. */
  presenceKey?: string;
}

/** A JSON object sent in a broadcast or a presence. */
export type Payload = Record<string, unknown>;

/** A message another client sent in the channel. */
export interface BroadcastMessage {
  event: string;
  payload: Payload;
}

/** One connection's presence. */
export interface PresenceEntry {
  presence_ref: string;
  payload: Payload;
}

/** The presence of a channel: the entries of each presence key. */
export type PresenceState = Record<string, PresenceEntry[]>;

/** Presence entries that arrived or left under a key. */
export interface PresenceChange {
  key: string;
  entries: PresenceEntry[];
}

/**
 * News about a channel: `joined`, after every (re)connection; `closed` when the server refused
 * or closed it, which is final; `error` for a problem that leaves the channel open.
 */
export type ChannelStatus =
  | { status: 'joined' }
  | { status: 'closed'; error: BaseveoError }
  | { status: 'error'; error: BaseveoError };

/** What a channel needs from the client's connection. */
export interface ChannelLink {
  /** Sends a message if the socket is open, and reports whether it did. */
  send(message: Record<string, unknown>): boolean;
  /** Joins the channel now if the connection is ready, and after every reconnection. */
  attach(id: string, handle: ChannelHandle): void;
  /** Forgets the channel; the connection closes once nothing uses it. */
  detach(id: string): void;
}

/** What the client's connection calls on a channel. */
export interface ChannelHandle {
  join(): void;
  receive(message: ChannelMessage): void;
  disconnected(): void;
  /** Reports a problem that leaves the channel open. */
  report(error: BaseveoError): void;
  /** Closes the channel for good, after the connection could not go on. */
  close(error: BaseveoError): void;
}

const ackTimeoutMilliseconds = 10_000;

const payloadSchema = z.record(z.string(), z.unknown());
const entrySchema = z.object({ presence_ref: z.string(), payload: payloadSchema });
const stateSchema = z.record(z.string(), z.array(entrySchema));

/** Messages from the server about a channel. */
export const channelMessageSchemas = [
  z.object({ type: z.literal('joined'), id: z.string(), presence_key: z.string() }),
  z.object({ type: z.literal('left'), id: z.string() }),
  z.object({ type: z.literal('ack'), id: z.string(), ref: z.string() }),
  z.object({
    type: z.literal('broadcast'),
    id: z.string(),
    event: z.string(),
    payload: payloadSchema,
  }),
  z.object({ type: z.literal('presence_state'), id: z.string(), state: stateSchema }),
  z.object({
    type: z.literal('presence_diff'),
    id: z.string(),
    joins: stateSchema,
    leaves: stateSchema,
  }),
] as const;

/** A channel message from the server, or an error about the channel. */
export type ChannelMessage =
  | z.output<(typeof channelMessageSchemas)[number]>
  | {
      type: 'error';
      id: string;
      ref?: string | undefined;
      code: string;
      message: string;
      details: ErrorDetails;
    };

type PresenceEvent = 'sync' | 'join' | 'leave';

/** Server refusals after which the channel is closed rather than kept. */
const closingReasons = new Set(['channel_access_revoked', 'channel_access_denied']);

/**
 * A channel, made by `realtime.channel(topic)`. Register listeners with `on`, then call
 * `subscribe` to join.
 */
export class RealtimeChannel {
  readonly topic: string;
  readonly #id: string;
  readonly #options: ChannelOptions;
  readonly #link: ChannelLink;
  readonly #broadcastListeners = new Map<string, ((message: BroadcastMessage) => void)[]>();
  readonly #presenceListeners = {
    sync: [] as (() => void)[],
    join: [] as ((change: PresenceChange) => void)[],
    leave: [] as ((change: PresenceChange) => void)[],
  };
  readonly #pending = new Map<string, (result: Result<undefined>) => void>();
  #onStatus: ((status: ChannelStatus) => void) | undefined;
  #subscribed = false;
  #joined = false;
  #presenceKey: string | undefined;
  #presence: PresenceState = {};
  #tracked: Payload | undefined;
  #nextRef = 0;

  constructor(topic: string, id: string, options: ChannelOptions, link: ChannelLink) {
    this.topic = topic;
    this.#id = id;
    this.#options = options;
    this.#link = link;
  }

  /** Listens to the broadcasts named `event`, or to all of them with `*`. */
  on(
    type: 'broadcast',
    filter: { event: string },
    callback: (message: BroadcastMessage) => void,
  ): this;
  /** Listens to the presence: `sync` after every change, `join` and `leave` for each key. */
  on(type: 'presence', filter: { event: 'sync' }, callback: () => void): this;
  on(
    type: 'presence',
    filter: { event: 'join' | 'leave' },
    callback: (change: PresenceChange) => void,
  ): this;
  on(
    type: 'broadcast' | 'presence',
    filter: { event: string },
    callback: ((message: BroadcastMessage) => void) | ((change: PresenceChange) => void),
  ): this {
    if (type === 'broadcast') {
      const listeners = this.#broadcastListeners.get(filter.event) ?? [];
      // The broadcast overload pairs this callback with broadcast messages.
      listeners.push(callback as (message: BroadcastMessage) => void);
      this.#broadcastListeners.set(filter.event, listeners);
      return this;
    }
    const event = filter.event as PresenceEvent;
    if (event === 'sync') {
      this.#presenceListeners.sync.push(callback as () => void);
    } else {
      this.#presenceListeners[event].push(callback as (change: PresenceChange) => void);
    }
    return this;
  }

  /** Joins the channel; `onStatus` hears when it is joined, refused or closed. */
  subscribe(onStatus?: (status: ChannelStatus) => void): this {
    if (this.#subscribed) {
      return this;
    }
    this.#subscribed = true;
    this.#onStatus = onStatus;
    this.#link.attach(this.#id, {
      join: () => {
        this.#join();
      },
      receive: (message) => {
        this.#receive(message);
      },
      disconnected: () => {
        this.#disconnected();
      },
      report: (error) => {
        this.#onStatus?.({ status: 'error', error });
      },
      close: (error) => {
        this.#stop();
        this.#onStatus?.({ status: 'closed', error });
      },
    });
    return this;
  }

  /** Leaves the channel. */
  unsubscribe(): void {
    if (!this.#subscribed) {
      return;
    }
    if (this.#joined) {
      this.#link.send({ type: 'leave', id: this.#id });
    }
    this.#stop();
  }

  /**
   * Sends a broadcast to the other members. With the `ack` option, resolves once the server has
   * delivered it; otherwise once it is sent.
   */
  send(message: { event: string; payload?: Payload }): Promise<Result<undefined>> {
    if (!this.#joined) {
      return Promise.resolve(failure(notJoined()));
    }
    const broadcast = {
      type: 'broadcast',
      id: this.#id,
      event: message.event,
      payload: message.payload ?? {},
    };
    if (this.#options.ack !== true) {
      this.#link.send(broadcast);
      return Promise.resolve(success(undefined));
    }
    return this.#request(broadcast);
  }

  /**
   * Shares this client's presence, replacing the previous one. Before the channel is joined, it
   * is kept and shared on joining; it is shared again after every reconnection.
   */
  track(payload: Payload): Promise<Result<undefined>> {
    this.#tracked = payload;
    if (!this.#joined) {
      return Promise.resolve(success(undefined));
    }
    return this.#request({ type: 'track', id: this.#id, payload });
  }

  /** Removes this client's presence. */
  untrack(): Promise<Result<undefined>> {
    this.#tracked = undefined;
    if (!this.#joined) {
      return Promise.resolve(success(undefined));
    }
    return this.#request({ type: 'untrack', id: this.#id });
  }

  /** The current presence of the channel. */
  presenceState(): PresenceState {
    return structuredClone(this.#presence);
  }

  /** The key this client's presence is shared under, once joined. */
  get presenceKey(): string | undefined {
    return this.#presenceKey;
  }

  #join(): void {
    this.#link.send({
      type: 'join',
      id: this.#id,
      topic: this.topic,
      private: this.#options.private ?? false,
      self: this.#options.self ?? false,
      ...(this.#options.presenceKey === undefined
        ? {}
        : { presence_key: this.#options.presenceKey }),
    });
  }

  #request(message: Record<string, unknown>): Promise<Result<undefined>> {
    this.#nextRef += 1;
    const ref = String(this.#nextRef);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#settle(
          ref,
          failure(new BaseveoError(0, 'timeout', 'the server did not confirm the message in time')),
        );
      }, ackTimeoutMilliseconds);
      this.#pending.set(ref, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      if (!this.#link.send({ ...message, ref })) {
        this.#settle(ref, failure(notJoined()));
      }
    });
  }

  #settle(ref: string, result: Result<undefined>): void {
    const resolve = this.#pending.get(ref);
    this.#pending.delete(ref);
    resolve?.(result);
  }

  #receive(message: ChannelMessage): void {
    switch (message.type) {
      case 'joined':
        this.#joined = true;
        this.#presenceKey = message.presence_key;
        this.#onStatus?.({ status: 'joined' });
        if (this.#tracked !== undefined) {
          void this.#retrack(this.#tracked);
        }
        return;
      case 'ack':
        this.#settle(message.ref, success(undefined));
        return;
      case 'broadcast':
        for (const name of [message.event, '*']) {
          for (const listener of this.#broadcastListeners.get(name) ?? []) {
            listener({ event: message.event, payload: message.payload });
          }
        }
        return;
      case 'presence_state':
        this.#presence = message.state;
        this.#emitSync();
        return;
      case 'presence_diff':
        this.#applyDiff(message.joins, message.leaves);
        return;
      case 'error':
        this.#receiveError(message);
        return;
      case 'left':
        return;
    }
  }

  /** Shares the kept presence again after a (re)join; a refusal is reported as a status. */
  async #retrack(payload: Payload): Promise<void> {
    const result = await this.#request({ type: 'track', id: this.#id, payload });
    if (result.error !== null) {
      this.#onStatus?.({ status: 'error', error: result.error });
    }
  }

  #receiveError(message: Extract<ChannelMessage, { type: 'error' }>): void {
    const error = new BaseveoError(0, message.code, message.message, message.details);
    if (message.ref !== undefined && this.#pending.has(message.ref)) {
      this.#settle(message.ref, failure(error));
      return;
    }
    const reason = message.details.reason;
    if (
      !this.#joined ||
      message.code === 'internal_error' ||
      (reason !== undefined && closingReasons.has(reason))
    ) {
      // A refused join, or a channel the server closed: forgotten, so not joined again.
      this.#stop();
      this.#onStatus?.({ status: 'closed', error });
      return;
    }
    this.#onStatus?.({ status: 'error', error });
  }

  #applyDiff(joins: PresenceState, leaves: PresenceState): void {
    const remaining: PresenceState = {};
    for (const [key, entries] of Object.entries(this.#presence)) {
      const left = new Set((leaves[key] ?? []).map((entry) => entry.presence_ref));
      const kept = entries.filter((entry) => !left.has(entry.presence_ref));
      if (kept.length > 0) {
        remaining[key] = kept;
      }
    }
    this.#presence = remaining;
    for (const [key, entries] of Object.entries(joins)) {
      this.#presence[key] = [...(this.#presence[key] ?? []), ...entries];
    }
    for (const [key, entries] of Object.entries(joins)) {
      for (const listener of this.#presenceListeners.join) {
        listener({ key, entries });
      }
    }
    for (const [key, entries] of Object.entries(leaves)) {
      for (const listener of this.#presenceListeners.leave) {
        listener({ key, entries });
      }
    }
    this.#emitSync();
  }

  #emitSync(): void {
    for (const listener of this.#presenceListeners.sync) {
      listener();
    }
  }

  /** The connection dropped: the server forgot the channel and this client's presence. */
  #disconnected(): void {
    this.#joined = false;
    this.#presence = {};
    this.#failPending();
  }

  #stop(): void {
    this.#subscribed = false;
    this.#joined = false;
    this.#presence = {};
    this.#failPending();
    this.#link.detach(this.#id);
  }

  #failPending(): void {
    for (const ref of [...this.#pending.keys()]) {
      this.#settle(ref, failure(notJoined()));
    }
  }
}

function notJoined(): BaseveoError {
  return new BaseveoError(
    0,
    'channel_not_joined',
    'the channel is not joined: call subscribe() and wait for the joined status',
  );
}

/** Reads an error message about a channel into the shape the channel handles. */
export function channelError(
  decoded: unknown,
  message: { id: string; ref?: string | undefined; code: string; message: string },
): ChannelMessage {
  return { type: 'error', ...message, details: detailsFrom(decoded, false) };
}
