import {correctionDescription, occupancyCorrectionProblem, parseOccupancyCount} from '../../shared/occupancy';
import {matchesLightMode, reviewedOverrides} from '../../shared/light-overrides';
import {Api, ApiError, ReceiptCleanupError, UnconfirmedChange, type AccountAction, type CommandKind, type ReadinessIssue} from './api';
import {watch} from './live';
import {Mapping, type PassAction} from './mapping';
import type {PassSummary} from './spool';
import {forgetPairing, pair, phoneFingerprint} from './pairing';
import {credentialsFor, randomId, type Platform} from './platform';
import {observeFreshness, type Home, type Runtime} from './models';
import {coordinatorEndpoint, type Json} from './validation';
// A Manager-only denial does not establish whether the account is still a Viewer.
export type Property = Home | (Omit<Home, 'role'> & {role: 'unverified'});
export function canConfigure(home: Property | null): home is Home & {role: 'owner' | 'manager'} {
  return home?.role === 'owner' || home?.role === 'manager';
}
export type DeviceTab = 'lights' | 'cameras' | 'occupancy';
export type LightPin = {tab: 'lights'; id: string; entity: string | undefined};
export type HomePin = LightPin | {tab: 'cameras' | 'occupancy' | 'zone'; id: string; entity?: never};
export const homePinLimit = 6;
export function sameHomePin(a: HomePin, b: HomePin): boolean {
  return a.tab === b.tab && a.id === b.id && a.entity === b.entity;
}
export function pinnedLight(runtime: Runtime, pin: LightPin) {
  // A fixture can keep its ID when it is assigned to a different Home Assistant entity.
  return runtime.lights.find(light => light.id === pin.id && light.entity === pin.entity);
}
type CountEdit = {text: string; queuedFrom?: number; correctionId?: string};
export interface State {
  session: 'loading' | 'signedOut' | 'totp' | 'ready';
  homes: Property[];
  homesLoaded: boolean;
  home: Property | null;
  runtime: Runtime | null;
  busy: boolean;
  signOutPending: boolean;
  error: string | null;
  commandStatus: string | null;
  needsRefresh: boolean;
  live: string;
  pins: readonly HomePin[];
  countEdits: ReadonlyMap<string, CountEdit>;
}
export function propertyNeedsRefresh(state: State): boolean {
  return state.needsRefresh || state.home?.role === 'unverified' ||
    (!!state.runtime && state.live !== 'Live' && state.live !== 'Connecting');
}
export function samePropertyReview(reviewed: Runtime | null, current: Runtime | null): boolean {
  return reviewed?.homeId === current?.homeId && reviewed?.worldRevision === current?.worldRevision &&
    reviewed?.configRevision === current?.configRevision && reviewed?.edge.id === current?.edge.id;
}
export function retirementProblem(runtime: Runtime, light: Runtime['lights'][number]): string | undefined {
  if (light.managed !== false || light.zones.length || !light.entity)
    return 'Turn off management and clear zone assignments in Studio before retiring this selection.';
  if (light.mode !== 'auto' || light.overrideId !== undefined || light.overrideUntil !== undefined)
    return 'Resume Auto before retiring this selection.';
  if (!runtime.edge.id || !runtime.edge.online || runtime.edge.state !== 'online' ||
      runtime.lifecycle !== 'shadow' || runtime.applied !== 'shadow' || runtime.lifecycleStatus !== 'applied' ||
      runtime.appliedRevision !== runtime.configRevision)
    return 'To retire this selection, wait for the controller to confirm Shadow and the latest settings.';
  return undefined;
}

export class Controller {
  private state: State = {
    session: 'loading',
    homes: [],
    homesLoaded: false,
    home: null,
    runtime: null,
    busy: false,
    signOutPending: false,
    error: null,
    commandStatus: null,
    needsRefresh: false,
    live: 'Stopped',
    pins: [],
    countEdits: new Map(),
  };
  private listeners = new Set<() => void>();
  private generation = 0;
  private sessionGeneration = 0;
  private accountEpoch = 0;
  private foregroundEpoch = 0;
  private operation = 0;
  private signingOut?: Promise<void>;
  private challenge: string | null = null;
  private stopLive?: () => void;
  private disposed = false;
  private foreground = true;
  private foregroundRefreshPending = false;
  private freshnessTimer?: ReturnType<typeof setTimeout>;
  private correction?: {id: string; sectionId: string; name: string; requestedCount: number};
  private legacyOrigin: string;
  api: Api;
  mapping: Mapping;
  constructor(
    private native: Platform,
    origin: string,
  ) {
    const credentials = credentialsFor(native);
    this.api = new Api(origin, credentials, () => randomId(native), undefined, native);
    this.legacyOrigin = this.api.origin;
    this.mapping = new Mapping(native, credentials, () => this.publish({}));
  }
  private async useCoordinator(origin: string): Promise<void> {
    const scope = origin === this.legacyOrigin ? undefined : origin;
    if (origin === this.api.origin && scope === this.mapping.coordinator) return;
    await this.mapping.dispose();
    const credentials = this.api.credentials;
    this.api = new Api(origin, credentials, () => randomId(this.native), undefined, this.native);
    this.mapping = new Mapping(this.native, credentials, () => this.publish({}), undefined, scope, this.mapping.spool);
  }
  async changeCoordinator(address: string): Promise<boolean> {
    let confirmed = false;
    await this.run(async () => {
      if (this.state.session !== 'signedOut' || await this.api.restore())
        throw new Error('Sign out before switching coordinators.');
      const origin = coordinatorEndpoint(address);
      if (new URL(origin).hostname.endsWith('.invalid'))
        throw new Error('Enter your own HTTPS coordinator address.');
      if (origin !== this.api.origin) {
        await this.api.credentials.write('lumen_coordinator', origin);
        await this.useCoordinator(origin);
        this.publish({homes: [], homesLoaded: false, home: null, runtime: null});
      }
      confirmed = true;
    });
    return confirmed;
  }
  getSnapshot = (): State => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private publish(patch: Partial<State>): void {
    if (this.disposed) return;
    const next = {...this.state, ...patch};
    // Keep only IDs and count drafts for one authorized visit, even if the same property reopens.
    if (patch.runtime === null || next.home?.id !== this.state.home?.id || next.home?.role !== this.state.home?.role) {
      next.pins = [];
      next.countEdits = new Map();
      this.correction = undefined;
      next.commandStatus = null;
    } else if (next.runtime && (patch.runtime || patch.commandStatus)) {
      // The controller result can beat the HTTP receipt. Neither the next count
      // nor another operator's correction establishes what happened to ours.
      const pending = this.correction;
      const history = next.runtime.corrections;
      if (pending) {
        const result = history?.find(row => row.correctionId === pending.id &&
          row.sectionId === pending.sectionId && row.requestedCount === pending.requestedCount);
        if (result && result.status !== 'queued') {
          next.commandStatus = pending.name + ' · ' + correctionDescription(result);
          this.correction = undefined;
        } else if (!result && patch.runtime) {
          next.commandStatus = pending.name + ' · Correction accepted. Controller result unavailable. Review the current count.';
        }
      }
    }
    if (next.countEdits.size && next.runtime && (patch.commandStatus || (patch.runtime &&
        (patch.runtime.sections !== this.state.runtime?.sections || patch.runtime.corrections !== this.state.runtime?.corrections)))) {
      const remaining = new Map<string, CountEdit>();
      for (const {id, count} of next.runtime.sections) {
        const draft = next.countEdits.get(id);
        if (!draft) continue;
        const target = parseOccupancyCount(draft.text);
        if (target === count) continue;
        const result = draft.correctionId && next.runtime.corrections?.find(row =>
          row.correctionId === draft.correctionId && row.sectionId === id && row.requestedCount === target);
        if (result && result.status === 'applied') continue;
        if ((result && result.status !== 'queued') || (draft.correctionId && !result && patch.runtime)) {
          remaining.set(id, {text: draft.text});
        } else if (draft.queuedFrom === undefined || draft.queuedFrom === count) remaining.set(id, draft);
      }
      next.countEdits = remaining;
    }
    this.state = next;
    this.listeners.forEach((listener) => listener());
  }
  setPin(home: string, target: HomePin, selected: boolean): void {
    const {runtime, pins} = this.state;
    if (runtime?.homeId !== home || this.state.home?.role === 'unverified') return;
    const next = pins.filter(pin => !sameHomePin(pin, target));
    if (selected) {
      if (next.length !== pins.length || next.length >= homePinLimit) return;
      if (target.tab === 'lights' && !pinnedLight(runtime, target)) return;
      next.push(target);
    }
    this.publish({pins: next});
  }
  editCount(home: string, id: string, text: string): void {
    const {runtime, countEdits} = this.state;
    if (runtime?.homeId !== home || !canConfigure(this.state.home)) return;
    const section = runtime.sections.find(item => item.id === id);
    if (!section) return;
    const next = new Map(countEdits);
    if (parseOccupancyCount(text) === section.count) next.delete(id);
    else next.set(id, {text});
    this.publish({countEdits: next});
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
      try {
        await this.api.totp(challenge, code);
      } catch (error) {
        if (session !== this.sessionGeneration || this.disposed) return;
        if (error instanceof ApiError && error.code === 'invalid_totp_challenge') {
          this.challenge = null;
          this.publish({session: 'signedOut'});
        } else if (error instanceof ApiError && error.code === 'invalid_credentials') {
          throw new Error('Check your authenticator or recovery code and try again.');
        }
        throw error;
      }
      if (session !== this.sessionGeneration || this.disposed) return;
      this.challenge = null;
      this.publish({session: 'ready'});
      await this.loadHomes();
    });
  }
  /** Only authenticated coordinator responses can invalidate the phone session. */
  private async authenticated<T>(request: Promise<T>): Promise<T> {
    const session = this.sessionGeneration;
    try {
      return await request;
    } catch (error) {
      if (session === this.sessionGeneration && error instanceof ApiError && error.sessionRejected)
        await this.endSession(true, error.message);
      throw error;
    }
  }
  /** Keep private responses inside the session and foreground that requested them. */
  accountAction<T>(
    operation: (api: Api, action: AccountAction) => Promise<T>, accept: (value: T) => void,
    scope: 'review' | 'session' = 'review',
  ): Promise<void> {
    return this.run(async () => {
      if (this.state.session !== 'ready' || !this.foreground) return;
      const session = this.sessionGeneration;
      // Session-only setup survives a role change. Household reviews also
      // expire when access changes. Neither survives leaving the foreground.
      const revision = () => scope === 'session' ? this.foregroundEpoch : this.accountEpoch;
      const epoch = revision();
      const action: AccountAction = {
        current: () => !this.disposed && this.foreground && epoch === revision() && session === this.sessionGeneration,
      };
      try {
        const value = await this.authenticated(operation(this.api, action));
        if (!action.current()) return;
        accept(value);
        await action.delivered?.();
      } catch (error) {
        if (action.current()) throw error;
      }
    });
  }
  deleteAccount(review: string, email: string, password: string, code: string): Promise<void> {
    return this.run(async () => {
      if (this.state.session !== 'ready' || !this.foreground) return;
      if (this.mapping.active) throw new Error('Finish or cancel the mapping pass before deleting your account.');
      const session = this.sessionGeneration;
      await this.authenticated(this.api.deleteAccount(review, email, password, code));
      if (session === this.sessionGeneration) await this.endSession(true);
    });
  }
  logout(): Promise<void> {
    return this.endSession(false);
  }
  private endSession(alreadyRevoked: boolean, reason: string | null = null): Promise<void> {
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
      homesLoaded: false,
      live: 'Stopped',
      error: reason,
      commandStatus: null,
      needsRefresh: false,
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
            : reason,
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
      epoch = this.accountEpoch,
      captureId = this.mapping.active,
      {home, runtime} = this.state;
    if (!(await ask()) || generation !== this.generation || epoch !== this.accountEpoch || this.disposed ||
        this.signingOut || this.state.signOutPending || !this.foreground) return;
    const current = this.state.runtime;
    if (capture && (!home || !this.mapping.capturing(home.id) || captureId !== this.mapping.active)) return;
    if (home?.id !== this.state.home?.id || home?.role !== this.state.home?.role ||
        (!capture && (!samePropertyReview(runtime, current) || !stillCurrent(current)))) {
      this.publish({error: 'This property changed. Review the current settings and confirm again.'});
      return;
    }
    await action();
  }
  private async loadHomes(): Promise<void> {
    const generation = this.generation;
    let homes: Home[];
    try {
      homes = await this.authenticated(this.api.homes());
    } catch (error) {
      if (generation === this.generation) this.publish({homesLoaded: false});
      throw error;
    }
    if (generation !== this.generation) return;
    this.publish({homes, homesLoaded: true});
    const saved = await this.api.credentials.read('lumen_selected_home_id');
    if (generation !== this.generation) return;
    const home = homes.find((h) => h.id === saved);
    if (home) await this.select(home);
  }
  async select(requested: Property | null): Promise<void> {
    if (this.disposed || this.signingOut || this.state.signOutPending) return;
    // A tap on an older row cannot restore a role the coordinator has since denied.
    const cached = requested && this.state.homes.find(item => item.id === requested.id);
    const home = cached?.role === 'unverified' ? cached : requested;
    const generation = ++this.generation;
    this.stopLive?.();
    this.stopLive = undefined;
    clearTimeout(this.freshnessTimer);
    const selection = this.mapping.select(canConfigure(home) ? home.id : null);
    this.publish({home, runtime: null, live: home ? 'Connecting' : 'Stopped', error: null,
      commandStatus: null, needsRefresh: false});
    try {
      try {
        await selection;
      } catch {
        if (generation === this.generation && !this.mapping.shutdownError)
          this.mapping.detail = 'Mapping recovery is unavailable. Encrypted frames have been preserved.';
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
  private async removeProperty(home: string, error: ApiError): Promise<void> {
    // Losing Viewer access affects the whole household. A missing property only affects its own row.
    const household = error.code === 'forbidden' ? this.state.home?.householdId : undefined;
    ++this.accountEpoch;
    const clearing = this.select(null);
    this.publish({
      homes: this.state.homes.filter(item => item.id !== home && (!household || item.householdId !== household)),
      error: 'This property is no longer available. Refresh properties or check your access with the Owner.',
    });
    await clearing;
  }
  private async loadRuntime(home: string, generation: number): Promise<void> {
    let runtime: Runtime;
    try {
      runtime = await this.authenticated(this.api.runtime(home));
    } catch (error) {
      if (generation === this.generation && !this.disposed && error instanceof ApiError && error.propertyRejected)
        await this.removeProperty(home, error);
      throw error;
    }
    if (generation !== this.generation || this.disposed) return;
    this.apply(runtime);
    if (this.foreground && propertyNeedsRefresh(this.state))
      this.publish({needsRefresh: false, live: 'Connecting'});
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
          if (generation !== this.generation || !this.foreground) return;
          // A reconnect attempt alone does not restore a lost subscription.
          if (live === 'Connecting' && propertyNeedsRefresh(this.state)) return;
          this.publish({live});
        },
        (error) => {
          if (generation !== this.generation || !this.foreground || this.disposed) return;
          if (error.sessionRejected) void this.endSession(true, error.message);
          else if (error.propertyRejected) void this.removeProperty(home, error);
        },
      );
    }
  }
  private apply(runtime: Runtime, access?: 'unverified'): void {
    const old = this.state.runtime;
    if (this.state.home?.id !== runtime.homeId) return;
    if (old && (runtime.eventSequence < old.eventSequence ||
        runtime.worldRevision < old.worldRevision || runtime.configRevision < old.configRevision)) {
      // A live frame can overtake the HTTP role check. Keep the newer observations
      // but honor a restriction immediately. A stale response cannot raise access.
      const rank = {unverified: -1, viewer: 0, manager: 1, owner: 2};
      if (!runtime.home || rank[runtime.home.role] >= rank[this.state.home.role]) return;
      runtime = {...old, home: {...this.state.home, role: runtime.home.role}};
    }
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
    const summary: Property | undefined = access ? {...this.state.home, role: access} : runtime.home;
    if (summary && summary.role !== this.state.home.role) {
      ++this.accountEpoch;
      if (canConfigure(summary) !== canConfigure(this.state.home)) {
        const generation = this.generation;
        void this.mapping.select(canConfigure(summary) ? summary.id : null).catch(() => {
          if (generation === this.generation && !this.mapping.shutdownError)
            this.publish({error: 'Mapping could not change access. Check camera status and reopen the property.'});
        });
      }
    }
    this.publish({runtime: observed.runtime,
      ...(summary && summary !== this.state.home
        ? {home: summary, homes: this.state.homes.map(item => item.id === summary.id ? summary : item)}
        : {}),
    });
  }
  refresh(): Promise<void> {
    return this.run(async () => {
      const home = this.state.home;
      if (home) await this.loadRuntime(home.id, this.generation);
      else await this.loadHomes();
    });
  }
  checkReadiness(show: (issues: ReadinessIssue[]) => void): Promise<void> {
    return this.run(async () => {
      const {home, runtime} = this.state;
      if (this.state.session !== 'ready' || !this.foreground || !canConfigure(home) || !runtime ||
          propertyNeedsRefresh(this.state)) return;
      const generation = this.generation, epoch = this.accountEpoch;
      const current = () => !this.disposed && this.foreground && generation === this.generation && epoch === this.accountEpoch;
      let report;
      try {
        report = await this.authenticated(this.api.readiness(home.id));
      } catch (error) {
        if (generation !== this.generation || this.disposed) return;
        if (error instanceof ApiError && error.propertyRejected) {
          if (error.code === 'home_not_found') return this.removeProperty(home.id, error);
          // Fence the old subscription and its cached role before checking Viewer access.
          this.stopLive?.();
          this.stopLive = undefined;
          const checking = ++this.generation;
          this.apply({...(this.state.runtime ?? runtime), home: undefined}, 'unverified');
          if (!this.foreground) return;
          this.publish({live: 'Checking access', needsRefresh: true});
          try { await this.loadRuntime(home.id, checking); }
          catch {
            if (checking === this.generation)
              this.publish({live: 'Access unconfirmed', error: 'Refresh this property to check your access.'});
          }
          return;
        }
        if (current()) throw new Error('Could not verify activation readiness. Check the connection and try again.');
        return;
      }
      if (!current()) return;
      const latest = this.state.runtime;
      if (propertyNeedsRefresh(this.state) || report.homeId !== home.id ||
          report.worldRevision !== runtime.worldRevision || report.configRevision !== runtime.configRevision ||
          latest?.worldRevision !== report.worldRevision || latest.configRevision !== report.configRevision)
        throw new Error('Refresh this property and check readiness again. The readings changed.');
      show(report.issues);
    });
  }
  command(
    kind: CommandKind,
    id: string,
    body: Json,
    onAccepted?: () => void,
  ): Promise<void> {
    return this.run(async () => {
      const {home, runtime} = this.state,
        generation = this.generation;
      if (!this.foreground || propertyNeedsRefresh(this.state))
        throw new Error('Refresh this property before sending another request.');
      this.correction = undefined;
      this.publish({commandStatus: null});
      if (
        !canConfigure(home) ||
        !runtime ||
        ((kind === 'lifecycle' || kind === 'cloud' || kind === 'retire') && home.role !== 'owner')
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
      const section = kind === 'occupancy' ? runtime.sections.find(item => item.id === id) : undefined;
      const reviewedEdit = section && this.state.countEdits.get(id);
      if (kind === 'occupancy' && (!section || typeof body.count !== 'number' ||
          !Number.isSafeInteger(body.count) || body.count < 0 || body.count > 10_000))
        throw new Error('Select a current section and enter a whole number from 0 to 10,000.');
      if (section) {
        const problem = occupancyCorrectionProblem(section.coverage, section.inferred);
        if (problem) throw new Error(problem);
      }
      const lightCommand = kind === 'mode' || kind === 'wallSwitch';
      const fixture = lightCommand || kind === 'retire' ? runtime.lights.find(light => light.id === id) : undefined;
      if (kind === 'retire') {
        if (!fixture || !runtime.edge.expiresAt || runtime.edge.expiresAt <= Date.now() || this.state.live !== 'Live')
          throw new Error('Refresh the controller and review this selection again.');
        const problem = retirementProblem(runtime, fixture);
        if (problem) throw new Error(problem);
      }
      const releasing = kind === 'mode' && body.mode === 'auto' && fixture?.mode !== 'auto';
      if (lightCommand && (!fixture || (fixture.managed === false && !releasing)))
        throw new Error('Select a current managed light before changing its mode.');
      const overrides = kind === 'resumeAll' ? reviewedOverrides(runtime.lights) : undefined;
      if (overrides && (!overrides.length || !runtime.edge.id || !runtime.edge.online ||
          this.state.live !== 'Live' || !runtime.edge.expiresAt || runtime.edge.expiresAt <= Date.now())) {
        throw new Error('Refresh the property and review the current overrides.');
      }
      const request = section
        ? {count: body.count, expected_count: section.count, expected_world_revision: runtime.worldRevision,
          ...(runtime.edge.id ? {expected_edge_id: runtime.edge.id} : {})}
        : kind === 'retire' ? {expected_config_revision: runtime.configRevision, expected_world_revision: runtime.worldRevision,
          expected_edge_id: runtime.edge.id, expected_entity_id: fixture?.entity}
        : overrides ? {expected_config_revision: runtime.configRevision, expected_edge_id: runtime.edge.id,
          expected_overrides: overrides.map(({id: lightId, mode, overrideId}) =>
            ({id: lightId, mode, ...(overrideId && {override_id: overrideId})}))}
        : {...body, expected_config_revision: runtime.configRevision,
          ...(kind === 'mode' && fixture && {expected_override_mode: fixture.mode,
            ...(fixture.mode !== 'auto' && {expected_override_id: fixture.overrideId ?? null})}),
          ...(kind === 'lifecycle' && body.lifecycle === 'active' ? {expected_world_revision: runtime.worldRevision} : {})};
      let uncertain = false, cleanup = '';
      let correctionId: string | undefined;
      try {
        const accepted = await this.authenticated(this.api.mutation(home.id, kind, id, request));
        if (section && typeof accepted.correction_id === 'string') correctionId = accepted.correction_id;
      } catch (error) {
        if (error instanceof UnconfirmedChange) uncertain = true;
        else if (error instanceof ReceiptCleanupError) {
          cleanup = error.message;
          correctionId = error.correctionId;
        }
        else {
          // Recheck stale configuration or reduced access without replaying the write.
          if (generation === this.generation && error instanceof ApiError && (error.propertyRejected || error.status === 409)) {
            try {
              await this.loadRuntime(home.id, generation);
            } catch {
              if (generation === this.generation)
                this.publish({needsRefresh: true, error: 'The request was rejected. Refresh this property to check access and configuration.'});
              return;
            }
            if (error.code === 'revision_conflict')
              throw new Error(section ? 'The count, world or controller changed. Review the latest reading and confirm again.'
                : kind === 'mode' ? 'The light or its mode changed. Review the latest state and confirm again.'
                : 'This property changed. Review its latest configuration and confirm again.');
          }
          throw error;
        }
      }
      if (generation !== this.generation || this.disposed) return;
      if (!uncertain) {
        if (section && correctionId && typeof body.count === 'number') {
          this.correction = {id: correctionId, sectionId: id, requestedCount: body.count, name: section.name};
        }
        if (section && reviewedEdit && this.state.countEdits.get(id) === reviewedEdit &&
            parseOccupancyCount(reviewedEdit.text) === body.count) {
          // The next reading can arrive before the receipt, even if the follow-up read fails.
          const edits = new Map(this.state.countEdits);
          if (this.state.runtime?.sections.find(item => item.id === id)?.count === section.count)
            edits.set(id, {...reviewedEdit, queuedFrom: section.count, ...(correctionId && {correctionId})});
          else edits.delete(id);
          this.publish({countEdits: edits});
        }
        onAccepted?.();
        this.publish({commandStatus: section
          ? `Queued correction for ${section.name} to ${body.count}. Check the next controller report.`
          : kind === 'retire' ? 'Selection retired. Check the controller sync status. Home Assistant is unchanged.'
          : kind === 'wallSwitch' ? 'Wall-switch behavior saved for future changes.'
          : 'Request accepted. Check reported state for confirmation.', error: cleanup || null});
      }
      try {
        await this.loadRuntime(home.id, generation);
      } catch {
        if (generation === this.generation)
          this.publish({needsRefresh: true, error: (uncertain ? 'Could not confirm this change. ' : cleanup && cleanup + ' ') +
            'The latest state is unavailable. Refresh this property before sending another request.'});
        return;
      }
      if (uncertain && generation === this.generation && !this.disposed) {
        const latest = this.state.runtime;
        const automatic = latest && overrides && new Set(latest.lights.filter(light => light.mode === 'auto').map(light => light.id));
        // A matching reading is useful evidence, never proof of this write or physical actuation.
        const matches = latest && (
          kind === 'occupancy' ? latest.sections.some(s => s.id === id && s.count === body.count) :
          kind === 'retire' ? !latest.lights.some(light => light.id === id) :
          kind === 'lifecycle' ? latest.lifecycle === body.lifecycle :
          kind === 'cloud' ? latest.cameras.some(c => c.id === id && c.cloudEnabled === body.enabled) :
          overrides && automatic ? overrides.every(item => automatic.has(item.id)) :
          latest.lights.some(light => light.id === id && (kind === 'wallSwitch' ? light.wallSwitchReturn === body.return_to_auto :
            kind === 'mode' ? matchesLightMode({overrideMode: light.mode,
              overrideId: light.overrideId, overrideUntil: light.overrideUntil}, body.mode, body.return_to_auto) :
            light.classification === body.classification && light.inferred === body.inferred_occupancy_eligible))
        );
        this.publish(matches
          ? {commandStatus: 'The latest reading matches your request. Its receipt is unconfirmed.'}
          : {error: 'Could not confirm this change. The latest reading differs. Review it before trying again.'});
      }
    });
  }
  forgetPairing(): Promise<void> {
    return this.run(async () => {
      const {home} = this.state;
      if (!canConfigure(home) || !this.foreground)
        throw new Error('Select a property you can configure.');
      await this.mapping.replacePairing(home.id, current => forgetPairing(
        this.native, this.api.credentials, home.id, () => this.foreground && current(), this.mapping.coordinator,
      ), 'forget');
    });
  }
  phoneFingerprint(): Promise<string | null> {
    return phoneFingerprint(this.native, this.api.credentials);
  }
  pair(
    address: string,
    code: string,
    confirm: (fingerprint: string) => Promise<boolean>,
  ): Promise<void> {
    return this.run(async () => {
      const home = this.state.home,
        generation = this.generation;
      if (!canConfigure(home))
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
  async retryCameraStop(): Promise<void> {
    if (!this.mapping.shutdownError || this.disposed || this.state.signOutPending) return;
    const generation = this.generation;
    const {home} = this.state;
    try {
      // Allow cleanup even when the original home or role is no longer available.
      await this.mapping.select(canConfigure(home) ? home.id : null);
    } catch {
      if (generation === this.generation && !this.mapping.active)
        this.publish({error: 'Camera stopped. Check storage and reopen the property to recover saved frames.'});
    }
  }
  capture(action: 'start' | 'finish' | 'cancel' | 'sync'): Promise<void> {
    if (this.disposed || this.signingOut) return Promise.resolve();
    if (
      action === 'cancel' &&
      canConfigure(this.state.home)
    ) {
      const generation = this.generation;
      return this.mapping.cancel(this.state.home.id).catch(() => {
        if (generation === this.generation)
          this.publish({
            error: this.mapping.active ? 'Capture cancellation failed. Retry to release the camera.'
              : 'The pass was not deleted. Check storage and retry Discard saved pass.',
          });
      });
    }
    return this.run(async () => {
      const home = this.state.home;
      if (!canConfigure(home))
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
      if (!canConfigure(home) || !this.foreground)
        throw new Error('Return to an active mapping pass first.');
      const latest = this.mapping.status?.worldRevision ?? this.state.runtime?.worldRevision;
      if (latest !== revision) throw new Error('The base world changed. Review the survey coordinates.');
      this.mapping.mark(home.id, {position_m: position, world_revision: revision});
    });
  }
  discardSavedPass(pass: PassSummary, report: (detail: string) => void): Promise<void> {
    return this.run(async () => {
      const epoch = this.accountEpoch, mapping = this.mapping;
      const current = () => !this.disposed && this.foreground && epoch === this.accountEpoch && this.mapping === mapping;
      const detail = await mapping.discardSavedPass(pass, current);
      if (current()) report(detail);
    });
  }
  resolvePass(captureId: string, action: PassAction, digest?: string): Promise<void> {
    return this.run(async () => {
      const {home} = this.state;
      if (!canConfigure(home) || !this.foreground)
        throw new Error('Select a property you can configure.');
      await this.mapping.resolvePass(home.id, captureId, action, digest);
    });
  }
  async setForeground(active: boolean): Promise<void> {
    if (this.disposed) return;
    this.foreground = active;
    if (active && this.state.runtime) this.apply(this.state.runtime);
    if (!active) {
      ++this.foregroundEpoch;
      ++this.accountEpoch;
      this.foregroundRefreshPending = false;
      this.stopLive?.();
      this.stopLive = undefined;
      clearTimeout(this.freshnessTimer);
      this.publish({live: 'Paused in background'});
      await this.mapping.background();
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
