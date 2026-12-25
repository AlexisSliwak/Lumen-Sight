import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import WebSocket from 'ws';
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  decodeEdgeServerControl,
  encodeEdgeControlMessage,
  encodeEdgeHello,
  encodeEdgeRuntimeEvent,
  encodeEdgeRuntimeSnapshot,
} from '../protocol-v2.js';
import type {RuntimeSnapshot} from '../types.js';
import type {EdgeStore} from './store.js';

export interface CloudLinkOptions {
  readonly endpoint: string;
  readonly edgeId: string;
  readonly sessionToken: string;
  readonly reconnectBeforeMs?: number;
  readonly reconnectDelayMs?: number;
  readonly outboxBatchSize?: number;
  readonly heartbeatIntervalMs?: number;
  readonly allowInsecureTransport?: boolean;
}

interface CloudMessage {
  readonly type?: string;
  readonly outbox_ids?: number[];
  readonly command?: unknown;
  readonly home_id?: string;
  readonly expected_sequence?: number;
  readonly homes?: ReadonlyArray<{
    readonly home_id: string;
    readonly expected_sequence: number;
    readonly world_revision: number;
    readonly config_revision: number;
  }>;
}

export class CloudLink extends EventEmitter {
  readonly #store: EdgeStore;
  readonly #options: Required<CloudLinkOptions>;
  #socket: WebSocket | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #rotationTimer: NodeJS.Timeout | undefined;
  #heartbeatTimer: NodeJS.Timeout | undefined;
  #stopped = true;
  #sending = false;

  constructor(store: EdgeStore, options: CloudLinkOptions) {
    super();
    const endpoint = new URL(options.endpoint);
    if (!['ws:', 'wss:'].includes(endpoint.protocol)) {
      throw new Error('Cloud edge endpoint must use WS or WSS.');
    }
    const allowInsecureTransport =
      options.allowInsecureTransport ??
      process.env.NODE_ENV !== 'production';
    if (endpoint.protocol !== 'wss:' && !allowInsecureTransport) {
      throw new Error('Production cloud edge transport must use WSS.');
    }
    this.#store = store;
    this.#options = {
      endpoint: endpoint.toString(),
      edgeId: options.edgeId,
      sessionToken: options.sessionToken,
      reconnectBeforeMs: options.reconnectBeforeMs ?? 12 * 60 * 1000,
      reconnectDelayMs: options.reconnectDelayMs ?? 2000,
      outboxBatchSize: options.outboxBatchSize ?? 128,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 20_000,
      allowInsecureTransport,
    };
    if (
      !Number.isSafeInteger(this.#options.heartbeatIntervalMs) ||
      this.#options.heartbeatIntervalMs < 10 ||
      this.#options.heartbeatIntervalMs > 30_000
    ) {
      throw new Error('Cloud edge heartbeat interval is invalid.');
    }
  }

  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#rotationTimer);
    clearTimeout(this.#heartbeatTimer);
    const socket = this.#socket;
    this.#socket = undefined;
    this.#sending = false;
    socket?.close(1000, 'edge shutdown');
  }

  notifyOutbox(): void {
    void this.#flush();
  }

  async sendControl(message: unknown): Promise<void> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Cloud link is not connected.');
    }
    await new Promise<void>((resolve, reject) => {
      if (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL) {
        socket.send(
          encodeEdgeControlMessage(message, this.#options.edgeId),
          {binary: true},
          (error) => (error ? reject(error) : resolve()),
        );
      } else {
        socket.send(JSON.stringify(message), (error) =>
          error ? reject(error) : resolve(),
        );
      }
    });
  }

  async sendRuntimeSnapshot(snapshot: RuntimeSnapshot): Promise<void> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Cloud link is not connected.');
    }
    if (socket.protocol !== EDGE_PROTOBUF_SUBPROTOCOL) {
      await this.sendControl({
        type: 'runtime_snapshot',
        home_id: snapshot.home.id,
        event_sequence: snapshot.home.eventSequence,
        world_revision: snapshot.home.worldRevision,
        config_revision: snapshot.home.configRevision,
        snapshot: {
          cameras: snapshot.cameras,
          lights: snapshot.lights,
          occupancy: snapshot.occupancy,
        },
      });
      return;
    }
    await new Promise<void>((resolve, reject) => {
      socket.send(encodeEdgeRuntimeSnapshot(snapshot), {binary: true}, (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }

  async fetchWorld(homeId: string): Promise<Uint8Array> {
    const endpoint = new URL(this.#options.endpoint);
    endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
    endpoint.pathname =
      `/api/v2/homes/${encodeURIComponent(homeId)}/world`;
    endpoint.search = '';
    endpoint.hash = '';
    const response = await fetch(endpoint, {
      headers: {
        authorization: `Bearer ${this.#options.sessionToken}`,
        'x-lumen-edge-id': this.#options.edgeId,
        accept: 'application/octet-stream',
      },
    });
    if (!response.ok) {
      throw new Error(`World snapshot download failed with HTTP ${response.status}.`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async uploadWorld(
    homeId: string,
    expectedWorldRevision: number,
    content: Uint8Array,
    idempotencyKey: string = randomUUID(),
  ): Promise<{readonly digest: string; readonly worldRevision: number}> {
    if (
      !Number.isSafeInteger(expectedWorldRevision) ||
      expectedWorldRevision < 0
    ) {
      throw new Error('Expected world revision must be a non-negative integer.');
    }
    if (content.byteLength === 0 || content.byteLength > 64 * 1024 * 1024) {
      throw new Error('World snapshot size is invalid.');
    }
    const endpoint = new URL(this.#options.endpoint);
    endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
    endpoint.pathname =
      `/api/v2/edges/${encodeURIComponent(this.#options.edgeId)}` +
      `/homes/${encodeURIComponent(homeId)}/world`;
    endpoint.search = '';
    endpoint.hash = '';
    const response = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${this.#options.sessionToken}`,
        'x-lumen-edge-id': this.#options.edgeId,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        content_base64: Buffer.from(content).toString('base64'),
        expected_world_revision: expectedWorldRevision,
      }),
    });
    if (!response.ok) {
      throw new Error(
        `World snapshot upload failed with HTTP ${response.status}.`,
      );
    }
    const value = await response.json() as Record<string, unknown>;
    const digest = value.digest;
    const revision = value.world_revision ?? value.worldRevision;
    if (
      typeof digest !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(digest) ||
      typeof revision !== 'number' ||
      !Number.isSafeInteger(revision)
    ) {
      throw new Error('World snapshot upload returned an invalid receipt.');
    }
    return {digest, worldRevision: revision};
  }

  #connect(): void {
    if (this.#stopped || this.#socket) return;
    const socket = new WebSocket(
      this.#options.endpoint,
      EDGE_PROTOBUF_SUBPROTOCOL,
      {
        headers: {
          authorization: `Bearer ${this.#options.sessionToken}`,
          'x-lumen-edge-id': this.#options.edgeId,
        },
      },
    );
    this.#socket = socket;
    socket.on('open', () => {
      if (!this.#active(socket)) return;
      this.emit('connected');
      if (socket !== this.#socket) return;
      if (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL) {
        socket.send(
          encodeEdgeHello(this.#options.edgeId, this.#store.listHomes()),
          {binary: true},
        );
      } else {
        socket.send(JSON.stringify({
          type: 'edge_hello',
          protocol_version: 2,
          edge_id: this.#options.edgeId,
          homes: this.#store.listHomes().map((home) => ({
            home_id: home.id,
            event_sequence: home.eventSequence,
            world_revision: home.worldRevision,
            config_revision: home.configRevision,
          })),
        }));
      }
      this.#rotationTimer = setTimeout(() => {
        if (this.#active(socket)) {
          socket.close(1000, 'scheduled sequence-resumable reconnect');
        }
      }, this.#options.reconnectBeforeMs);
      this.#scheduleHeartbeat(socket);
      void this.#flush();
    });
    socket.on('message', (data, binary) => {
      if (!this.#active(socket)) return;
      let message: CloudMessage;
      if (binary) {
        if (socket.protocol !== EDGE_PROTOBUF_SUBPROTOCOL) {
          this.emit('diagnostic', 'Cloud sent unnegotiated binary control data.');
          return;
        }
        try {
          message = decodeEdgeServerControl(
            Buffer.from(data as Buffer),
            this.#options.edgeId,
          ) as CloudMessage;
        } catch (error) {
          this.emit(
            'diagnostic',
            error instanceof Error
              ? error.message
              : 'Cloud sent malformed protobuf control data.',
          );
          return;
        }
      } else {
        try {
          message = JSON.parse(data.toString()) as CloudMessage;
        } catch {
          this.emit('diagnostic', 'Cloud sent malformed JSON control data.');
          return;
        }
      }
      if (message.type === 'outbox_ack') {
        this.#store.acknowledgeEvents(message.outbox_ids ?? []);
        void this.#flush();
      } else if (message.type === 'command') {
        this.emit('command', message);
      } else if (message.type === 'edge_ready') {
        this.emit('edge-ready', message);
      } else if (message.type === 'resync_required') {
        this.emit('resync-required', message.home_id, message.expected_sequence);
      } else if (message.type === 'lease_revoked') {
        this.emit('lease-revoked', message.home_id);
      } else if (message.type === 'edge_error') {
        this.emit('diagnostic', 'Cloud rejected an edge control message.');
      } else if (message.type === 'runtime_snapshot_ack') {
        this.emit('runtime-snapshot-ack', message.home_id);
      }
    });
    socket.on('error', (error) => {
      if (socket === this.#socket && !this.#stopped) {
        this.emit('diagnostic', error.message);
      }
    });
    socket.on('close', () => {
      if (socket !== this.#socket) return;
      clearTimeout(this.#rotationTimer);
      clearTimeout(this.#heartbeatTimer);
      this.#socket = undefined;
      this.#sending = false;
      this.emit('disconnected');
      if (!this.#stopped) {
        this.#reconnectTimer = setTimeout(
          () => this.#connect(),
          this.#options.reconnectDelayMs,
        );
      }
    });
  }

  #active(socket: WebSocket): boolean {
    return socket === this.#socket && !this.#stopped && socket.readyState === WebSocket.OPEN;
  }

  #scheduleHeartbeat(socket: WebSocket): void {
    // A request from the previous link can settle after a restart.
    if (!this.#active(socket)) return;
    clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = setTimeout(() => {
      void this.#heartbeat(socket);
    }, this.#options.heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  async #heartbeat(socket: WebSocket): Promise<void> {
    if (!this.#active(socket)) return;
    try {
      const endpoint = new URL(this.#options.endpoint);
      endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
      endpoint.pathname =
        `/api/v2/edges/${encodeURIComponent(this.#options.edgeId)}/heartbeat`;
      endpoint.search = '';
      endpoint.hash = '';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#options.sessionToken}`,
          'x-lumen-edge-id': this.#options.edgeId,
          'content-type': 'application/json',
          'idempotency-key': `heartbeat-${randomUUID()}`,
        },
        body: '{}',
        signal: AbortSignal.timeout(
          Math.max(
            1_000,
            Math.min(10_000, this.#options.heartbeatIntervalMs),
          ),
        ),
      });
      if (!this.#active(socket)) return;
      if (!response.ok) {
        this.emit(
          'diagnostic',
          `Cloud lease heartbeat failed with HTTP ${response.status}.`,
        );
        if (response.status === 401 || response.status === 403) {
          this.emit('lease-revoked');
          socket.close(4403, 'edge credential rejected');
        }
        return;
      }
      this.emit('heartbeat');
    } catch (error) {
      if (!this.#active(socket)) return;
      this.emit(
        'diagnostic',
        error instanceof Error
          ? `Cloud lease heartbeat failed: ${error.message}`
          : 'Cloud lease heartbeat failed.',
      );
    } finally {
      this.#scheduleHeartbeat(socket);
    }
  }

  async #flush(): Promise<void> {
    const socket = this.#socket;
    if (this.#sending || !socket || !this.#active(socket)) return;
    this.#sending = true;
    try {
      const events = this.#store.pendingEvents(this.#options.outboxBatchSize);
      if (events.length === 0) return;
      if (socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL) {
        for (const event of events) {
          if (!this.#active(socket)) return;
          const home = this.#store.home(event.homeId);
          if (!home) continue;
          await new Promise<void>((resolve, reject) => {
            socket.send(
              encodeEdgeRuntimeEvent(event, this.#options.edgeId, home),
              {binary: true},
              (error) => (error ? reject(error) : resolve()),
            );
          });
        }
      } else {
        await new Promise<void>((resolve, reject) => {
          socket.send(JSON.stringify({
            type: 'runtime_events',
            events: events.map((event) => ({
              outbox_id: event.id,
              home_id: event.homeId,
              event_sequence: event.sequence,
              event_type: event.kind,
              payload: JSON.parse(event.payload) as unknown,
              observed_at: event.createdAt,
            })),
          }), (error) => error ? reject(error) : resolve());
        });
      }
    } catch (error) {
      if (!this.#active(socket)) return;
      this.emit(
        'diagnostic',
        error instanceof Error ? error.message : 'Cloud outbox send failed.',
      );
    } finally {
      if (socket === this.#socket) this.#sending = false;
    }
  }
}
