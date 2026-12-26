import {EventEmitter} from 'node:events';
import type {HomeAssistantPort} from '../runtime.js';
import {
  HomeAssistantAuthenticationError,
  HomeAssistantClient,
  type HaLightState,
  type HomeAssistantOptions,
} from './home-assistant.js';
import {
  saveHomeAssistantConfiguration,
  type StoredHomeAssistantConfiguration,
  validateHomeAssistantConfiguration,
} from './home-assistant-secret.js';
import type {SecretStore} from './secret-store.js';

export type HomeAssistantConnectionState =
  | 'unconfigured'
  | 'connecting'
  | 'online'
  | 'degraded'
  | 'auth_error';

export interface HomeAssistantStatus {
  readonly configured: boolean;
  readonly connected: boolean;
  readonly state: HomeAssistantConnectionState;
  readonly reconnectAttempt: number;
}

interface HomeAssistantConnection {
  readonly connected: boolean;
  connect(signal?: AbortSignal): Promise<void>;
  disconnect(): void;
  lightCandidates(): Promise<readonly HaLightState[]>;
  setLight(entityId: string, on: boolean): Promise<void>;
  on(event: 'light-state', listener: (state: HaLightState) => void): unknown;
  on(event: 'diagnostic', listener: (message: string) => void): unknown;
  on(event: 'disconnected', listener: () => void): unknown;
}

export interface HomeAssistantSupervisorOptions {
  readonly secrets: SecretStore;
  readonly initialConfiguration?: StoredHomeAssistantConfiguration;
  readonly reconnectMinimumMs?: number;
  readonly reconnectMaximumMs?: number;
  readonly clientFactory?: (
    options: HomeAssistantOptions,
  ) => HomeAssistantConnection;
}

/**
 * Owns the replaceable Home Assistant transport. The deterministic runtime sees
 * one stable port while configuration, validation, and reconnect remain in the
 * physical adapter.
 */
export class HomeAssistantSupervisor
  extends EventEmitter
  implements HomeAssistantPort
{
  readonly #secrets: SecretStore;
  readonly #minimumDelay: number;
  readonly #maximumDelay: number;
  readonly #clientFactory: (
    options: HomeAssistantOptions,
  ) => HomeAssistantConnection;
  #configuration: StoredHomeAssistantConfiguration | undefined;
  #client: HomeAssistantConnection | undefined;
  #generation = 0;
  #lifecycle = 0;
  #configurationTail: Promise<void> = Promise.resolve();
  readonly #candidates = new Map<HomeAssistantConnection, AbortController>();
  #attempt = 0;
  #state: HomeAssistantConnectionState = 'unconfigured';
  #connecting = false;
  #stopped = true;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: HomeAssistantSupervisorOptions) {
    super();
    this.#secrets = options.secrets;
    this.#minimumDelay = options.reconnectMinimumMs ?? 1_000;
    this.#maximumDelay = options.reconnectMaximumMs ?? 30_000;
    if (
      !Number.isSafeInteger(this.#minimumDelay) ||
      !Number.isSafeInteger(this.#maximumDelay) ||
      this.#minimumDelay < 1 ||
      this.#maximumDelay < this.#minimumDelay
    ) {
      throw new Error('Home Assistant reconnect delays are invalid.');
    }
    this.#clientFactory =
      options.clientFactory ??
      ((configuration) => new HomeAssistantClient(configuration));
    this.#configuration = options.initialConfiguration
      ? validateHomeAssistantConfiguration(options.initialConfiguration)
      : undefined;
    this.#state = this.#configuration ? 'degraded' : 'unconfigured';
  }

  get connected(): boolean {
    // The WebSocket opens before authentication and state subscription finish.
    return this.#state === 'online' && this.#client?.connected === true;
  }

  status(): HomeAssistantStatus {
    return {
      configured: this.#configuration !== undefined,
      connected: this.connected,
      state: this.#state,
      reconnectAttempt: this.#attempt,
    };
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    if (this.#configuration) this.#attemptConnection();
  }

  stop(): void {
    this.#lifecycle += 1;
    for (const [candidate, controller] of this.#candidates) {
      controller.abort();
      candidate.disconnect();
    }
    this.#candidates.clear();
    this.#stopped = true;
    this.#connecting = false;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#generation += 1;
    this.#client?.disconnect();
    this.#client = undefined;
    this.#state = this.#configuration ? 'degraded' : 'unconfigured';
  }

  disconnect(): void {
    this.stop();
  }

  /**
   * Validates a candidate against Home Assistant before replacing the working
   * credential. A failed validation leaves the prior connection and encrypted
   * secret untouched.
   */
  async configure(
    configuration: StoredHomeAssistantConfiguration,
  ): Promise<HomeAssistantStatus> {
    const validated = validateHomeAssistantConfiguration(configuration);
    const lifecycle = this.#lifecycle;
    // A secret publication and its transport installation form one ordered
    // operation, including asynchronous cleanup after the file rename.
    const operation = this.#configurationTail.then(() => this.#configure(validated, lifecycle));
    this.#configurationTail = operation.then(() => {}, () => {});
    return await operation;
  }

  async #configure(
    validated: StoredHomeAssistantConfiguration,
    lifecycle: number,
  ): Promise<HomeAssistantStatus> {
    if (lifecycle !== this.#lifecycle) {
      throw new Error('Home Assistant configuration was interrupted by shutdown.');
    }
    const candidate = this.#clientFactory(validated);
    const controller = new AbortController();
    this.#candidates.set(candidate, controller);
    const requireCurrentLifecycle = (): void => {
      if (lifecycle !== this.#lifecycle) {
        throw new Error('Home Assistant configuration was interrupted by shutdown.');
      }
    };
    try {
      await candidate.connect(controller.signal);
      requireCurrentLifecycle();
      await candidate.lightCandidates();
      requireCurrentLifecycle();
      await saveHomeAssistantConfiguration(this.#secrets, validated);
      requireCurrentLifecycle();
    } catch (error) {
      candidate.disconnect();
      throw error;
    } finally {
      this.#candidates.delete(candidate);
    }

    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#configuration = validated;
    this.#attempt = 0;
    this.#connecting = false;
    this.#install(candidate);
    if (candidate.connected) {
      this.#state = 'online';
      this.emit('connected');
    } else {
      // Validation succeeded, but the transport may close during secret publication.
      this.#state = 'degraded';
      this.emit('disconnected');
      this.#scheduleReconnect();
    }
    return this.status();
  }

  async lightCandidates(): Promise<readonly HaLightState[]> {
    if (!this.#client || !this.#configuration) {
      throw new Error('Home Assistant is not configured on this edge.');
    }
    return await this.#client.lightCandidates();
  }

  async setLight(entityId: string, on: boolean): Promise<void> {
    if (!this.#client || !this.#configuration) {
      throw new Error('Home Assistant is not configured on this edge.');
    }
    if (!this.connected) throw new Error('Home Assistant is not ready for commands.');
    return await this.#client.setLight(entityId, on);
  }

  #attemptConnection(): void {
    if (
      this.#stopped ||
      this.#connecting ||
      this.connected ||
      !this.#configuration
    ) {
      return;
    }
    this.#connecting = true;
    this.#state = 'connecting';
    const client = this.#clientFactory(this.#configuration);
    this.#install(client);
    void client.connect()
      .then(() => {
        if (client !== this.#client || this.#stopped) return;
        if (!client.connected) throw new Error('Home Assistant disconnected during setup.');
        this.#attempt = 0;
        this.#state = 'online';
        this.emit('connected');
      })
      .catch((error: unknown) => {
        if (client !== this.#client || this.#stopped) return;
        if (error instanceof HomeAssistantAuthenticationError) {
          clearTimeout(this.#timer);
          this.#timer = undefined;
          this.#state = 'auth_error';
          this.emit(
            'diagnostic',
            'Home Assistant authentication failed; update the local credential.',
          );
          return;
        }
        client.disconnect();
        this.#state = 'degraded';
        this.emit(
          'diagnostic',
          'Home Assistant connection failed; retry is scheduled.',
        );
        this.#scheduleReconnect();
      })
      .finally(() => {
        if (client === this.#client) this.#connecting = false;
      });
  }

  #install(client: HomeAssistantConnection): void {
    const previous = this.#client;
    const generation = ++this.#generation;
    this.#client = client;
    if (previous && previous !== client) previous.disconnect();

    client.on('light-state', (state: HaLightState) => {
      if (generation === this.#generation) this.emit('light-state', state);
    });
    client.on('diagnostic', (message: string) => {
      if (generation !== this.#generation) return;
      this.emit('diagnostic', redactDiagnostic(message));
    });
    client.on('disconnected', () => {
      if (generation !== this.#generation || this.#stopped) return;
      if (this.#state === 'auth_error') return;
      this.#state = 'degraded';
      this.emit('disconnected');
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (
      this.#stopped ||
      this.#state === 'auth_error' ||
      this.#timer ||
      !this.#configuration
    ) {
      return;
    }
    this.#attempt += 1;
    const exponent = Math.min(this.#attempt - 1, 10);
    const delay = Math.min(
      this.#maximumDelay,
      this.#minimumDelay * (2 ** exponent),
    );
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#attemptConnection();
    }, delay);
    this.#timer.unref();
  }
}

function redactDiagnostic(message: string): string {
  if (message === 'Home Assistant returned malformed JSON.') return message;
  if (/auth/iu.test(message)) return 'Home Assistant authentication failed.';
  return 'Home Assistant transport diagnostic.';
}
