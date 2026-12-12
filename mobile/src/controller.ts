import {Api} from './api';
import {watch} from './live';
import {Mapping} from './mapping';
import {pair} from './pairing';
import {credentialsFor, randomId, type Platform} from './platform';
import {observeFreshness, type Home, type Runtime} from './models';
import {coordinatorEndpoint, type Json} from './validation';
export interface State {
  session: 'loading' | 'signedOut' | 'totp' | 'ready';
  homes: Home[];
  home: Home | null;
  runtime: Runtime | null;
  busy: boolean;
  signOutPending: boolean;
  error: string | null;
  live: string;
}
export class Controller {
  private state: State = {
    session: 'loading',
    homes: [],
    home: null,
    runtime: null,
    busy: false,
    signOutPending: false,
    error: null,
    live: 'Stopped',
  };
  private listeners = new Set<() => void>();
  private generation = 0;
  private sessionGeneration = 0;
  private accountEpoch = 0;
  private operation = 0;
  private signingOut?: Promise<void>;
  private challenge: string | null = null;
  private stopLive?: () => void;
  private disposed = false;
  private foreground = true;
  private foregroundRefreshPending = false;
  private freshnessTimer?: ReturnType<typeof setTimeout>;
  private legacyOrigin: string;
  api: Api;
  mapping: Mapping;
  constructor(
    private native: Platform,
    origin: string,
  ) {
    const credentials = credentialsFor(native);
    this.api = new Api(origin, credentials, () => randomId(native));
    this.legacyOrigin = this.api.origin;
    this.mapping = new Mapping(native, credentials, () => this.publish({}));
  }
  private async useCoordinator(origin: string): Promise<void> {
    const scope = origin === this.legacyOrigin ? undefined : origin;
    if (origin === this.api.origin && scope === this.mapping.coordinator) return;
    await this.mapping.dispose();
    const credentials = this.api.credentials;
    this.api = new Api(origin, credentials, () => randomId(this.native));
    this.mapping = new Mapping(this.native, credentials, () => this.publish({}), undefined, scope);
  }
  changeCoordinator(address: string): Promise<void> {
    return this.run(async () => {
      if (this.state.session !== 'signedOut' || await this.api.restore())
        throw new Error('Sign out before switching coordinators.');
      const origin = coordinatorEndpoint(address);
      if (origin === this.api.origin) return;
      if (new URL(origin).hostname.endsWith('.invalid'))
        throw new Error('Enter your own HTTPS coordinator address.');
      await this.api.credentials.write('lumen_coordinator', origin);
      await this.useCoordinator(origin);
      this.publish({homes: [], home: null, runtime: null});
    });
  }
  getSnapshot = (): State => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private publish(patch: Partial<State>): void {
    if (this.disposed) return;
    this.state = {...this.state, ...patch};
    this.listeners.forEach((listener) => listener());
  }
  private async run(operation: () => Promise<void>): Promise<void> {
    if (
      this.state.busy || this.state.signOutPending || this.disposed || this.signingOut
    ) return;
    const generation = this.generation,
      operationId = ++this.operation;
    this.publish({busy: true, error: null});
    try {
      await operation();
    } catch (error) {
      if (generation === this.generation)
        this.publish({
          error: error instanceof Error ? error.message : 'Operation failed.',
        });
    } finally {
      if (operationId === this.operation) {
        this.publish({busy: false});
        if (this.foregroundRefreshPending && this.foreground) {
          this.foregroundRefreshPending = false;
          void this.refresh();
        }
      }
    }
  }
  async initialize(): Promise<void> {
    const session = this.sessionGeneration;
    await this.run(async () => {
      const credentials = this.api.credentials;
      const saved = await credentials.read('lumen_coordinator');
      const original = await credentials.read('lumen_original_coordinator');
      // Bind pre-upgrade home-only pairings and journals once. A later app
      // update with a different default must never inherit those uploads.
      const legacy = original ?? await credentials.read('lumen_session_endpoint') ?? this.api.origin;
      if (session !== this.sessionGeneration || this.disposed) return;
      this.legacyOrigin = coordinatorEndpoint(legacy);
      if (!original) await credentials.write('lumen_original_coordinator', this.legacyOrigin);
      if (session !== this.sessionGeneration || this.disposed) return;
      await this.useCoordinator(saved ? coordinatorEndpoint(saved) : this.api.origin);
      if (session !== this.sessionGeneration || this.disposed) return;
      const restored = await this.api.restore();
      if (session !== this.sessionGeneration || this.disposed) return;
      if (restored) {
        // Keep sign-out reachable when a coordinator is temporarily unavailable.
        this.publish({session: 'ready'});
        await this.loadHomes();
      } else this.publish({session: 'signedOut'});
    });
    if (session === this.sessionGeneration && this.state.session === 'loading')
      this.publish({session: 'signedOut'});
  }
  login(email: string, password: string): Promise<void> {
    return this.run(async () => {
      const session = this.sessionGeneration;
      if (new URL(this.api.origin).hostname.endsWith('.invalid'))
        throw new Error('Connect your HTTPS coordinator before signing in.');
      const challenge = await this.api.login(email, password);
      if (session !== this.sessionGeneration || this.disposed) return;
      this.challenge = challenge;
      if (challenge) this.publish({session: 'totp'});
      else {
        this.publish({session: 'ready'});
        await this.loadHomes();
      }
    });
  }
  totp(code: string): Promise<void> {
    return this.run(async () => {
      const session = this.sessionGeneration,
        challenge = this.challenge;
      if (!challenge) return;
      await this.api.totp(challenge, code);
      if (session !== this.sessionGeneration || this.disposed) return;
      this.challenge = null;
      this.publish({session: 'ready'});
      await this.loadHomes();
    });
  }
  /** Keep private responses inside the session and foreground that requested them. */
  accountAction<T>(operation: (api: Api) => Promise<T>, accept: (value: T) => void): Promise<void> {
    return this.run(async () => {
      if (this.state.session !== 'ready' || !this.foreground) return;
      const session = this.sessionGeneration;
      const epoch = this.accountEpoch;
      const value = await operation(this.api);
      if (!this.disposed && this.foreground && epoch === this.accountEpoch && session === this.sessionGeneration) accept(value);
    });
  }
  deleteAccount(review: string, email: string, password: string, code: string): Promise<void> {
    return this.run(async () => {
      if (this.state.session !== 'ready' || !this.foreground) return;
      if (this.mapping.active) throw new Error('Finish or cancel the mapping pass before deleting your account.');
      const session = this.sessionGeneration;
      await this.api.deleteAccount(review, email, password, code);
      if (session === this.sessionGeneration) await this.endSession(true);
    });
  }
  logout(): Promise<void> {
    return this.endSession(false);
  }
  private endSession(alreadyRevoked: boolean): Promise<void> {
    if (this.signingOut) return this.signingOut;
    if (this.disposed) return Promise.resolve();
    ++this.generation;
    ++this.sessionGeneration;
    ++this.operation;
    this.foregroundRefreshPending = false;
    this.challenge = null;
    this.stopLive?.();
    this.stopLive = undefined;
    clearTimeout(this.freshnessTimer);
    this.publish({
      session: 'signedOut',
      busy: true,
      signOutPending: true,
      home: null,
      runtime: null,
      homes: [],
      live: 'Stopped',
      error: null,
    });
    this.signingOut = (async () => {
      // Invalidate authentication immediately, even when native camera shutdown is pending.
      const outcomes = await Promise.allSettled([
        this.mapping.select(null),
        this.api.logout(alreadyRevoked),
      ]);
      const pending = outcomes.some((outcome) => outcome.status === 'rejected');
      this.publish({
        signOutPending: pending,
        error: pending
          ? 'Sign-out cleanup is incomplete. Retry sign out before sharing this device.'
          : outcomes[1].status === 'fulfilled' && !outcomes[1].value
            ? 'Signed out on this device. Server sign-out could not be confirmed.'
            : null,
      });
    })().finally(() => {
      this.signingOut = undefined;
      this.publish({busy: false});
    });
    return this.signingOut;
  }
  async confirm(
    ask: () => Promise<boolean>,
    action: () => Promise<void>,
    capture = false,
    stillCurrent: (value: Runtime | null) => boolean = () => true,
  ): Promise<void> {
    if (this.disposed || this.signingOut || this.state.signOutPending) return;
    const generation = this.generation,
      captureId = this.mapping.active,
      {home, runtime} = this.state;
    if (!(await ask()) || generation !== this.generation || this.disposed ||
        this.signingOut || this.state.signOutPending || !this.foreground) return;
    const current = this.state.runtime;
    if (capture && (!home || !this.mapping.capturing(home.id) || captureId !== this.mapping.active)) return;
    if (home?.id !== this.state.home?.id || home?.role !== this.state.home?.role ||
        (!capture && (runtime?.worldRevision !== current?.worldRevision ||
          runtime?.configRevision !== current?.configRevision || !stillCurrent(current)))) {
      this.publish({error: 'This property changed. Review the current settings and confirm again.'});
      return;
    }
    await action();
  }
  private async loadHomes(): Promise<void> {
    const generation = this.generation;
    const homes = await this.api.homes();
    if (generation !== this.generation) return;
    this.publish({homes});
    const saved = await this.api.credentials.read('lumen_selected_home_id');
    if (generation !== this.generation) return;
    const home = homes.find((h) => h.id === saved);
    if (home) await this.select(home);
  }
  async select(home: Home | null): Promise<void> {
    if (this.disposed || this.signingOut || this.state.signOutPending) return;
    const generation = ++this.generation;
    this.stopLive?.();
    this.stopLive = undefined;
    clearTimeout(this.freshnessTimer);
    const selection = this.mapping.select(home && home.role !== 'viewer' ? home.id : null);
    this.publish({home, runtime: null, live: 'Connecting', error: null});
    try {
      try {
        await selection;
      } catch {
        this.mapping.detail =
          'Mapping recovery is unavailable. Encrypted frames have been preserved.';
      }
      if (generation !== this.generation) return;
      if (!home) {
        await this.api.credentials.delete('lumen_selected_home_id');
        return;
      }
      await this.api.credentials.write('lumen_selected_home_id', home.id);
      if (generation !== this.generation) return;
      await this.loadRuntime(home.id, generation);
    } catch {
      if (generation === this.generation)
        this.publish({
          error:
            'Property could not be loaded. Check the connection and retry.',
        });
    }
  }
  private async loadRuntime(home: string, generation: number): Promise<void> {
    const runtime = await this.api.runtime(home);
    if (generation !== this.generation || this.disposed) return;
    this.apply(runtime);
    // Live events can advance the displayed snapshot while the request is pending.
    const latest = this.state.runtime;
    if (!latest) return;
    this.stopLive?.();
    if (this.foreground) {
      this.foregroundRefreshPending = false;
      this.stopLive = watch(
        this.api,
        latest,
        (value) => {
          if (generation === this.generation && this.foreground)
            this.apply(value);
        },
        (live) => {
          if (generation === this.generation && this.foreground)
            this.publish({live});
        },
      );
    }
  }
  private apply(runtime: Runtime): void {
    const old = this.state.runtime;
    if (
      this.state.home?.id !== runtime.homeId ||
      (old &&
        (runtime.eventSequence < old.eventSequence ||
          runtime.worldRevision < old.worldRevision ||
          runtime.configRevision < old.configRevision))
    )
      return;
    clearTimeout(this.freshnessTimer);
    const now = Date.now();
    const observed = observeFreshness(runtime, now);
    if (this.foreground && observed.nextAt !== undefined) {
      const generation = this.generation;
      this.freshnessTimer = setTimeout(() => {
        if (generation === this.generation && this.foreground && this.state.runtime && !this.disposed)
          this.apply(this.state.runtime);
      }, Math.max(1, observed.nextAt - now));
    }
    this.publish({runtime: observed.runtime});
  }
  refresh(): Promise<void> {
    return this.run(async () => {
      const home = this.state.home;
      if (home) await this.loadRuntime(home.id, this.generation);
      else await this.loadHomes();
    });
  }
  command(
    kind: 'mode' | 'lifecycle' | 'cloud' | 'classification' | 'occupancy',
    id: string,
    body: Json,
  ): Promise<void> {
    return this.run(async () => {
      const {home, runtime} = this.state,
        generation = this.generation;
      if (
        !home ||
        !runtime ||
        home.role === 'viewer' ||
        ((kind === 'lifecycle' || kind === 'cloud') && home.role !== 'owner')
      )
        throw new Error('This operation is not permitted.');
      if (
        kind === 'classification' &&
        body.inferred_occupancy_eligible === true &&
        home.role !== 'owner'
      )
        throw new Error(
          'Only the Owner can enable inferred outdoor occupancy.',
        );
      const paths = {
        mode: `lights/${encodeURIComponent(id)}/mode`,
        lifecycle: 'lifecycle',
        cloud: `cameras/${encodeURIComponent(id)}/cloud-inference`,
        classification: `lights/${encodeURIComponent(id)}/classification`,
        occupancy: `occupancy/${encodeURIComponent(id)}/reconcile`,
      };
      const revisioned =
        kind === 'lifecycle' || kind === 'cloud' || kind === 'classification';
      await this.api.mutation(
        home.id,
        kind === 'mode' || kind === 'classification' ? 'PATCH' : 'POST',
        paths[kind],
        {
          ...body,
          ...(revisioned
            ? {expected_config_revision: runtime.configRevision}
            : {}),
        },
      );
      if (generation === this.generation)
        await this.loadRuntime(home.id, generation);
    });
  }
  pair(
    address: string,
    code: string,
    confirm: (fingerprint: string) => Promise<boolean>,
  ): Promise<void> {
    return this.run(async () => {
      const home = this.state.home,
        generation = this.generation;
      if (!home || home.role === 'viewer')
        throw new Error('Select a property you can configure.');
      await this.mapping.replacePairing(home.id, current => pair(
        this.native,
        this.api.credentials,
        home.id,
        address,
        code,
        confirm,
        () => generation === this.generation && !this.disposed && this.foreground && current(),
        undefined,
        this.mapping.coordinator,
      ));
    });
  }
  capture(action: 'start' | 'finish' | 'cancel' | 'sync'): Promise<void> {
    if (this.disposed || this.signingOut) return Promise.resolve();
    if (
      action === 'cancel' &&
      this.state.home &&
      this.state.home.role !== 'viewer'
    ) {
      const generation = this.generation;
      return this.mapping.cancel(this.state.home.id).catch(() => {
        if (generation === this.generation)
          this.publish({
            error: 'Capture cancellation failed. Retry to release the camera.',
          });
      });
    }
    return this.run(async () => {
      const home = this.state.home;
      if (!home || home.role === 'viewer')
        throw new Error('Select a property you can configure.');
      if (action === 'start') {
        if (!this.foreground)
          throw new Error('Return to the app before starting capture.');
        await this.mapping.start(home.id);
      } else await this.mapping[action]();
    });
  }
  mark(position: [number, number, number], revision: number): Promise<void> {
    return this.run(async () => {
      const {home} = this.state;
      if (!home || home.role === 'viewer' || !this.foreground)
        throw new Error('Return to an active mapping pass first.');
      const latest = this.mapping.status?.worldRevision ?? this.state.runtime?.worldRevision;
      if (latest !== revision) throw new Error('The base world changed. Review the survey coordinates.');
      this.mapping.mark(home.id, {position_m: position, world_revision: revision});
    });
  }
  resolvePass(captureId: string, action: 'apply' | 'discard', digest?: string): Promise<void> {
    return this.run(async () => {
      const {home} = this.state;
      if (!home || home.role === 'viewer' || !this.foreground)
        throw new Error('Select a property you can configure.');
      await this.mapping.resolvePass(home.id, captureId, action, digest);
    });
  }
  async setForeground(active: boolean): Promise<void> {
    if (this.disposed) return;
    this.foreground = active;
    if (active && this.state.runtime) this.apply(this.state.runtime);
    if (!active) {
      ++this.accountEpoch;
      this.foregroundRefreshPending = false;
      const generation = this.generation;
      this.stopLive?.();
      this.stopLive = undefined;
      clearTimeout(this.freshnessTimer);
      await this.mapping.finish(false);
      if (!this.foreground && generation === this.generation)
        this.publish({live: 'Paused in background'});
    } else if (this.state.session === 'ready' || this.state.home) {
      if (this.state.busy) this.foregroundRefreshPending = true;
      else await this.refresh();
    }
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.foregroundRefreshPending = false;
    ++this.generation;
    ++this.sessionGeneration;
    ++this.operation;
    this.stopLive?.();
    clearTimeout(this.freshnessTimer);
    this.listeners.clear();
    await this.mapping.dispose();
  }
}
