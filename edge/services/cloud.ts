import {createHash, randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import WebSocket from 'ws';
import {
  EDGE_PROTOBUF_SUBPROTOCOL,
  decodeEdgeServerControl,
  encodeEdgeControlMessage,
  encodeEdgeHello,
  encodeEdgeRuntimeEvent,
  encodeEdgeSnapshotMessages,
  cameraTelemetry,
  publicEventPayload,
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
  readonly outboxAckTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly allowInsecureTransport?: boolean;
  readonly worldRequestTimeoutMs?: number;
}

interface CloudMessage {
  readonly type?: string;
  readonly edge_id?: string;
  readonly outbox_ids?: number[];
  readonly command?: unknown;
  readonly home_id?: string;
  readonly event_sequence?: number;
  readonly expected_sequence?: number;
  readonly homes?: ReadonlyArray<{
    readonly home_id: string;
    readonly expected_sequence: number;
    readonly world_revision: number;
    readonly config_revision: number;
  }>;
}

const MAX_ACK_IDS_PER_TRANSACTION = 128;

interface OutboxDelivery {
  readonly socket: WebSocket;
  readonly pending: Map<number, number>;
  readonly acknowledged: Set<number>;
  ackTask?: NodeJS.Immediate;
  sending: boolean;
  requested: boolean;
  replay: number;
  timer?: NodeJS.Timeout;
}

export class CloudLink extends EventEmitter {
  readonly #store: EdgeStore;
  readonly #options: Required<CloudLinkOptions>;
  #socket: WebSocket | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #rotationTimer: NodeJS.Timeout | undefined;
  #heartbeatTimer: NodeJS.Timeout | undefined;
  #stopped = true;
  #delivery: OutboxDelivery | undefined;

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
      outboxAckTimeoutMs: options.outboxAckTimeoutMs ?? 5000,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 20_000,
      allowInsecureTransport,
      worldRequestTimeoutMs: options.worldRequestTimeoutMs ?? 30_000,
    };
    if (!Number.isSafeInteger(this.#options.outboxBatchSize) || this.#options.outboxBatchSize < 1) {
      throw new Error('Cloud outbox batch size must be a positive integer.');
    }
    if (!Number.isSafeInteger(this.#options.outboxAckTimeoutMs) ||
        this.#options.outboxAckTimeoutMs < 1 || this.#options.outboxAckTimeoutMs > 2_147_483_647) {
      throw new Error('Cloud outbox acknowledgement timeout is invalid.');
    }
    if (!Number.isSafeInteger(this.#options.worldRequestTimeoutMs) ||
        this.#options.worldRequestTimeoutMs < 1 || this.#options.worldRequestTimeoutMs > 2_147_483_647) {
      throw new Error('Cloud world request timeout is invalid.');
    }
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
    this.#releaseDelivery();
    this.#socket = undefined;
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
          ...(snapshot.lifecycleStatus ? {
            lifecycleStatus: snapshot.lifecycleStatus,
            appliedLifecycle: snapshot.appliedLifecycle,
            appliedConfigRevision: snapshot.appliedConfigRevision,
          } : {}),
          cameras: snapshot.cameras.map(cameraTelemetry),
          lights: snapshot.lights,
          occupancy: snapshot.occupancy,
          zones: snapshot.zones,
        },
      });
      return;
    }
    for (const message of encodeEdgeSnapshotMessages(snapshot)) {
      if (socket !== this.#socket || socket.readyState !== WebSocket.OPEN || this.#stopped) {
        throw new Error('Snapshot delivery was interrupted.');
      }
      await new Promise<void>((resolve, reject) => {
        socket.send(message, {binary: true}, error => error ? reject(error) : resolve());
      });
    }
  }

  #controlUrl(path: string): URL {
    const endpoint = new URL(this.#options.endpoint);
    endpoint.protocol = endpoint.protocol === 'wss:' ? 'https:' : 'http:';
    const prefix = /^(.*)\/api\/v2\/events(?:\/edge)?\/?$/u.exec(endpoint.pathname)?.[1] ?? '';
    endpoint.pathname = `${prefix}/api/v2/${path}`;
    endpoint.search = '';
    endpoint.hash = '';
    return endpoint;
  }

  async fetchWorld(homeId: string): Promise<Uint8Array> {
    const endpoint = this.#controlUrl(`homes/${encodeURIComponent(homeId)}/world`);
    const response = await fetch(endpoint, {
      headers: {
        authorization: `Bearer ${this.#options.sessionToken}`,
        'x-lumen-edge-id': this.#options.edgeId,
        accept: 'application/octet-stream',
      },
      signal: AbortSignal.timeout(this.#options.worldRequestTimeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`World snapshot download failed with HTTP ${response.status}.`);
    }
    return await boundedWorldResponse(response, 64 * 1024 * 1024);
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
    const endpoint = this.#controlUrl(
      `edges/${encodeURIComponent(this.#options.edgeId)}/homes/${encodeURIComponent(homeId)}/world`,
    );
    const response = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${this.#options.sessionToken}`,
        'x-lumen-edge-id': this.#options.edgeId,
        'content-type': 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        content_base64: Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('base64'),
        expected_world_revision: expectedWorldRevision,
      }),
      signal: AbortSignal.timeout(this.#options.worldRequestTimeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `World snapshot upload failed with HTTP ${response.status}.`,
      );
    }
    const value = JSON.parse(Buffer.from(await boundedWorldResponse(response, 64 * 1024))
      .toString('utf8')) as Record<string, unknown>;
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
    if (digest !== createHash('sha256').update(content).digest('hex') ||
        revision !== expectedWorldRevision + 1) {
      throw new Error('World snapshot receipt does not match the submitted content and revision.');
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
    const delivery: OutboxDelivery = {
      socket, pending: new Map(), acknowledged: new Set(), sending: false, requested: false, replay: 0,
    };
    this.#delivery = delivery;
    socket.on('open', () => {
      if (socket !== this.#socket || this.#stopped) return;
      this.emit('connected');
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
        if (socket === this.#socket && !this.#stopped) {
          socket.close(1000, 'scheduled sequence-resumable reconnect');
        }
      }, this.#options.reconnectBeforeMs);
      this.#scheduleHeartbeat(socket);
      void this.#flush();
    });
    socket.on('message', (data, binary) => {
      if (socket !== this.#socket || this.#stopped) return;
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
        if (Array.isArray(message.outbox_ids)) this.#queueAcknowledgements(delivery, message.outbox_ids);
      } else if (message.type === 'command') {
        this.emit('command', message);
      } else if (message.type === 'edge_ready') {
        if (message.edge_id !== this.#options.edgeId || !Array.isArray(message.homes) ||
            message.homes.some(home => typeof home?.home_id !== 'string' || !home.home_id ||
              !Number.isSafeInteger(home.expected_sequence) || home.expected_sequence < 1)) {
          this.emit('diagnostic', 'Cloud readiness notification is invalid for this edge.');
          return;
        }
        this.emit('edge-ready', message);
      } else if (message.type === 'resync_required') {
        this.emit('resync-required', message.home_id, message.expected_sequence);
      } else if (message.type === 'lease_revoked') {
        this.emit('lease-revoked', message.home_id);
      } else if (message.type === 'edge_error') {
        this.emit('diagnostic', 'Cloud rejected an edge control message.');
      } else if (message.type === 'runtime_snapshot_ack') {
        this.#commitAcknowledgements(delivery);
        delivery.pending.clear();
        delivery.replay += 1;
        this.emit('runtime-snapshot-ack', message.home_id, message.event_sequence);
        // The snapshot covers a compacted sequence gap. Replay the retained
        // rows now so exact-ID acknowledgements can drain them even when idle.
        void this.#flush();
      }
    });
    socket.on('error', (error) => {
      if (socket === this.#socket && !this.#stopped) {
        this.emit('diagnostic', error.message);
      }
    });
    socket.on('close', code => {
      if (socket !== this.#socket) return;
      clearTimeout(this.#rotationTimer);
      clearTimeout(this.#heartbeatTimer);
      this.#socket = undefined;
      this.#releaseDelivery();
      this.emit('disconnected');
      if (code === 4403) {
        this.emit('lease-revoked');
        return;
      }
      if (!this.#stopped) {
        this.#reconnectTimer = setTimeout(
          () => this.#connect(),
          this.#options.reconnectDelayMs,
        );
      }
    });
  }

  #queueAcknowledgements(delivery: OutboxDelivery, ids: readonly number[]): void {
    let received = false;
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id < 1) continue;
      received = true;
      delivery.acknowledged.add(id);
      if (delivery.acknowledged.size === MAX_ACK_IDS_PER_TRANSACTION) this.#commitAcknowledgements(delivery);
    }
    if (!received || delivery.ackTask) return;
    delivery.ackTask = setImmediate(() => {
      if (this.#delivery !== delivery) return;
      this.#commitAcknowledgements(delivery);
      void this.#flush();
    });
  }

  #commitAcknowledgements(delivery: OutboxDelivery): void {
    clearImmediate(delivery.ackTask);
    delete delivery.ackTask;
    if (!delivery.acknowledged.size) return;
    const ids = [...delivery.acknowledged];
    delivery.acknowledged.clear();
    try {
      this.#store.acknowledgeEvents(ids);
      for (const id of ids) delivery.pending.delete(id);
    } catch (error) {
      // The transaction rolled back. Its outstanding IDs retain their retry deadlines.
      this.emit('diagnostic', error instanceof Error ? error.message : 'Cloud outbox acknowledgement failed.');
    }
  }

  #releaseDelivery(): void {
    const delivery = this.#delivery;
    if (!delivery) return;
    this.#delivery = undefined;
    clearTimeout(delivery.timer);
    this.#commitAcknowledgements(delivery);
  }

  #scheduleHeartbeat(socket: WebSocket): void {
    // A late HTTP completion from an old connection cannot own the new timer.
    if (
      this.#stopped ||
      socket !== this.#socket ||
      socket.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    clearTimeout(this.#heartbeatTimer);
    this.#heartbeatTimer = setTimeout(() => {
      void this.#heartbeat(socket);
    }, this.#options.heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  async #heartbeat(socket: WebSocket): Promise<void> {
    if (
      this.#stopped ||
      socket !== this.#socket ||
      socket.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    try {
      const endpoint = this.#controlUrl(`edges/${encodeURIComponent(this.#options.edgeId)}/heartbeat`);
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
      if (this.#stopped || socket !== this.#socket || socket.readyState !== WebSocket.OPEN) return;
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
      if (this.#stopped || socket !== this.#socket || socket.readyState !== WebSocket.OPEN) return;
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
    const delivery = this.#delivery;
    if (!delivery || delivery.socket.readyState !== WebSocket.OPEN || this.#stopped) return;
    delivery.requested = true;
    if (delivery.sending) return;
    delivery.sending = true;
    clearTimeout(delivery.timer);
    let retryAt: number | undefined;
    try {
      do {
        delivery.requested = false;
        const replay = delivery.replay;
        // The server queues 64 messages per socket. Each protobuf event is a message;
        // reserve headroom for the hello, command results and snapshot recovery.
        const protobuf = delivery.socket.protocol === EDGE_PROTOBUF_SUBPROTOCOL;
        const window = protobuf ? Math.min(this.#options.outboxBatchSize, 32) : this.#options.outboxBatchSize;
        const events = this.#store.pendingEvents(window);
        const retained = new Set(events.map(event => event.id));
        // Compaction can remove telemetry without a remote acknowledgement.
        for (const id of delivery.pending.keys()) {
          if (!retained.has(id)) delivery.pending.delete(id);
        }
        const now = performance.now();
        const unsent = events.filter(event => (delivery.pending.get(event.id) ?? 0) <= now);
        if (protobuf) {
          const homesById = new Map<string, ReturnType<EdgeStore['home']>>();
          for (const event of unsent) {
            if (delivery !== this.#delivery || replay !== delivery.replay || this.#stopped) break;
            let home = homesById.get(event.homeId);
            if (home === undefined && !homesById.has(event.homeId)) {
              home = this.#store.home(event.homeId);
              homesById.set(event.homeId, home);
            }
            if (!home) continue;
            delivery.pending.set(event.id, performance.now() + this.#options.outboxAckTimeoutMs);
            await new Promise<void>((resolve, reject) => {
              delivery.socket.send(encodeEdgeRuntimeEvent(event, this.#options.edgeId, home),
                {binary: true}, error => error ? reject(error) : resolve());
            });
          }
        } else if (unsent.length > 0) {
          for (const event of unsent) delivery.pending.set(event.id, now + this.#options.outboxAckTimeoutMs);
          await new Promise<void>((resolve, reject) => {
            delivery.socket.send(JSON.stringify({
              type: 'runtime_events',
              events: unsent.map(event => ({
                outbox_id: event.id, home_id: event.homeId, event_sequence: event.sequence,
                event_type: event.kind, payload: publicEventPayload(event.kind, event.payload),
                observed_at: event.createdAt,
              })),
            }), error => error ? reject(error) : resolve());
          });
        }
      } while (delivery.requested && delivery === this.#delivery && !this.#stopped);
    } catch (error) {
      retryAt = performance.now() + this.#options.outboxAckTimeoutMs;
      if (delivery === this.#delivery && !this.#stopped) {
        this.emit('diagnostic', error instanceof Error ? error.message : 'Cloud outbox send failed.');
      }
    } finally {
      delivery.sending = false;
      if (delivery === this.#delivery && !this.#stopped &&
          (delivery.pending.size > 0 || delivery.requested || retryAt !== undefined)) {
        let deadline = retryAt ?? Infinity;
        if (retryAt === undefined) {
          for (const value of delivery.pending.values()) deadline = Math.min(deadline, value);
        }
        delivery.timer = setTimeout(() => {void this.#flush();}, Math.max(1, deadline - performance.now()));
        delivery.timer.unref();
      }
    }
  }

}

async function boundedWorldResponse(response: Response, maximumBytes: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Cloud world response exceeds its byte limit.');
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return Buffer.concat(chunks, length);
      length += chunk.value.byteLength;
      if (length > maximumBytes) throw new Error('Cloud world response exceeds its byte limit.');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
