import {EventEmitter} from 'node:events';
import WebSocket from 'ws';
import type {ReportedLightState} from '../types.js';

interface HaMessage {
  readonly id?: number;
  readonly type: string;
  readonly success?: boolean;
  readonly result?: unknown;
  readonly error?: {readonly code?: string; readonly message?: string};
  readonly event?: {
    readonly event_type?: string;
    readonly time_fired?: string;
    readonly data?: {
      readonly entity_id?: string;
      readonly old_state?: HaState | null;
      readonly new_state?: HaState | null;
    };
  };
}

export interface HaState {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly last_changed?: string;
  readonly last_updated?: string;
}

export interface HaLightState {
  readonly entityId: string;
  readonly name: string;
  readonly reportedState: ReportedLightState;
  readonly connected: boolean;
  readonly observedAt: number;
}

export interface HomeAssistantOptions {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly handshakeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

type PendingRequest = {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
};

export class HomeAssistantAuthenticationError extends Error {
  constructor() {
    super('Home Assistant rejected the configured access token.');
    this.name = 'HomeAssistantAuthenticationError';
  }
}

export class HomeAssistantClient extends EventEmitter {
  readonly #baseUrl: URL;
  readonly #accessToken: string;
  readonly #handshakeTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #pending = new Map<number, PendingRequest>();
  #socket: WebSocket | undefined;
  #nextId = 1;
  #subscriptionId: number | undefined;

  constructor(options: HomeAssistantOptions) {
    super();
    this.#baseUrl = new URL(options.baseUrl);
    if (!['http:', 'https:'].includes(this.#baseUrl.protocol)) {
      throw new Error('Home Assistant base URL must use HTTP or HTTPS.');
    }
    this.#accessToken = options.accessToken;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  }

  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.connected) return;
    const endpoint = new URL('/api/websocket', this.#baseUrl);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(endpoint);
    this.#socket = socket;

    await new Promise<void>((resolve, reject) => {
      let authenticated = false;
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
        socket.off('error', fail);
      };
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const succeed = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const timeout = setTimeout(() => {
        fail(new Error('Timed out authenticating with Home Assistant.'));
        socket.close();
      }, this.#handshakeTimeoutMs);
      const abort = (): void => {
        fail(new Error('Home Assistant connection aborted.'));
        socket.close();
      };
      signal?.addEventListener('abort', abort, {once: true});

      socket.once('error', fail);
      socket.on('message', (data) => {
        const raw = data.toString();
        // Skip JSON parsing for high-frequency non-light HA sensor events
        // (temperature, power, motion) while always parsing light.* events.
        if (
          authenticated &&
          raw.includes('"event_type":"state_changed"') &&
          raw.includes('"type":"event"') &&
          !raw.includes('"light.')
        ) {
          return;
        }
        let message: HaMessage;
        try {
          const decoded = JSON.parse(raw) as unknown;
          if (
            typeof decoded !== 'object' ||
            decoded === null ||
            typeof (decoded as {type?: unknown}).type !== 'string'
          ) {
            throw new Error('invalid Home Assistant message');
          }
          message = decoded as HaMessage;
        } catch {
          this.emit('diagnostic', 'Home Assistant returned malformed JSON.');
          return;
        }
        if (message.type === 'auth_required') {
          socket.send(JSON.stringify({type: 'auth', access_token: this.#accessToken}));
          return;
        }
        if (message.type === 'auth_invalid') {
          fail(new HomeAssistantAuthenticationError());
          socket.close();
          return;
        }
        if (message.type === 'auth_ok' && !authenticated) {
          authenticated = true;
          succeed();
          return;
        }
        this.#handleMessage(message);
      });
      socket.on('close', () => {
        this.#socket = undefined;
        this.#subscriptionId = undefined;
        const error = new Error('Home Assistant connection closed.');
        for (const pending of this.#pending.values()) {
          clearTimeout(pending.timeout);
          pending.reject(error);
        }
        this.#pending.clear();
        if (!authenticated) fail(error);
        this.emit('disconnected');
      });
      socket.on('error', () => {
        this.emit('diagnostic', 'Home Assistant transport error.');
      });
    });
    await this.subscribeStateChanges();
    this.emit('connected');
  }

  disconnect(): void {
    this.#socket?.close(1000, 'edge shutdown');
    this.#socket = undefined;
  }

  async states(): Promise<readonly HaState[]> {
    if (this.connected) {
      const states = await this.#request<unknown>({type: 'get_states'});
      if (!Array.isArray(states)) {
        throw new Error('Home Assistant returned malformed state data.');
      }
      return states.filter(isHaState);
    }
    return await this.#restStates();
  }

  async lightCandidates(): Promise<readonly HaLightState[]> {
    const states = await this.states();
    return states
      .filter((state) => state.entity_id.startsWith('light.'))
      .map(toLightState)
      .sort((left, right) =>
        left.name.localeCompare(right.name) || left.entityId.localeCompare(right.entityId),
      );
  }

  async setLight(entityId: string, on: boolean): Promise<void> {
    if (!/^light\.[a-z0-9_]+$/u.test(entityId)) {
      throw new Error('Home Assistant light entity ID is invalid.');
    }
    await this.#request({
      type: 'call_service',
      domain: 'light',
      service: on ? 'turn_on' : 'turn_off',
      target: {entity_id: entityId},
      return_response: false,
    });
  }

  async subscribeStateChanges(): Promise<void> {
    if (this.#subscriptionId !== undefined) return;
    const id = this.#nextId++;
    await this.#requestWithId(id, {
      id,
      type: 'subscribe_events',
      event_type: 'state_changed',
    });
    this.#subscriptionId = id;
  }

  #handleMessage(message: HaMessage): void {
    if (message.type === 'event' && message.id === this.#subscriptionId) {
      const state = message.event?.data?.new_state;
      if (state !== undefined && state !== null && !isHaState(state)) {
        this.emit('diagnostic', 'Home Assistant returned malformed state data.');
      } else if (isHaState(state) && state.entity_id.startsWith('light.')) {
        this.emit('light-state', toLightState(state));
      } else if (state === null) {
        const entityId = message.event?.data?.entity_id;
        if (typeof entityId === 'string' && entityId.startsWith('light.')) {
          this.emit('light-state', {entityId, name: entityId,
            reportedState: 'unavailable', connected: false, observedAt: Date.now()} satisfies HaLightState);
        }
      }
      return;
    }
    if (message.id === undefined) return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.success === false) {
      pending.reject(
        new Error(message.error?.message ?? message.error?.code ?? 'Home Assistant command failed.'),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  async #request<T = unknown>(command: Record<string, unknown>): Promise<T> {
    const id = this.#nextId++;
    return await this.#requestWithId<T>(id, {...command, id});
  }

  async #requestWithId<T>(
    id: number,
    command: Readonly<Record<string, unknown>>,
  ): Promise<T> {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('Home Assistant WebSocket is not connected.');
    }
    return await new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error('Home Assistant command timed out.'));
      }, this.#requestTimeoutMs);
      this.#pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timeout,
      });
      socket.send(JSON.stringify(command), (error) => {
        if (!error) return;
        this.#pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  async #restStates(): Promise<HaState[]> {
    const response = await fetch(new URL('/api/states', this.#baseUrl), {
      headers: {authorization: `Bearer ${this.#accessToken}`},
      signal: AbortSignal.timeout(this.#requestTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Home Assistant state bootstrap failed with HTTP ${response.status}.`);
    }
    const decoded = await response.json() as unknown;
    if (!Array.isArray(decoded)) {
      throw new Error('Home Assistant state bootstrap returned malformed data.');
    }
    return decoded.filter(isHaState);
  }
}

function isHaState(value: unknown): value is HaState {
  if (typeof value !== 'object' || value === null) return false;
  const state = value as Partial<HaState>;
  return (
    typeof state.entity_id === 'string' &&
    typeof state.state === 'string' &&
    typeof state.attributes === 'object' &&
    state.attributes !== null &&
    !Array.isArray(state.attributes)
  );
}

export function toLightState(state: HaState): HaLightState {
  const normalized = state.state.toLowerCase();
  const reportedState: ReportedLightState =
    normalized === 'on'
      ? 'on'
      : normalized === 'off'
        ? 'off'
        : normalized === 'unavailable'
          ? 'unavailable'
          : 'unknown';
  const label = state.attributes.friendly_name;
  const timestamp = Date.parse(state.last_updated ?? state.last_changed ?? '');
  return {
    entityId: state.entity_id,
    name: typeof label === 'string' ? label : state.entity_id,
    reportedState,
    connected: reportedState !== 'unavailable',
    observedAt: Number.isFinite(timestamp) ? timestamp : Date.now(),
  };
}
