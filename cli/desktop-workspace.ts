import {randomUUID} from 'node:crypto';
import {controllerDescription, type Reading, liveGroups, exportStatus} from '../shared/live-status.js';
import {reviewCalibration} from '../shared/calibration-input.js';
import {cameraAdvice} from '../shared/camera-health.js';
import {autoReturns, returnChoices, returnDescription, returnLabels, reviewedOverrides, sameOverrides,
  type AutoReturn} from '../shared/light-overrides.js';
import {correctionDescription, occupancyCorrectionProblem, parseOccupancyCount} from '../shared/occupancy.js';
import type {HomeLiveConnectionState, HomeLiveSubscription} from './services/home-live-stream.js';
import {UnreadableSessionError} from './services/session-store.js';
import {channelName} from '../shared/preferences.js';
import {feedbackUrl, runningChannel, runningNotes} from '../shared/releases.js';
import {lumenVersion} from './runtime.js';
import {openBrowser} from './services/processes.js';
import {deletionBlocked, householdImpact, sessionReview, type AccountHousehold, type AccountSession, type HouseholdAccess} from '../shared/account.js';
import {activationStep} from '../shared/activation.js';
import type {ActivationReadiness, CameraStatus, HomeSummary, LightRuntimeState, RuntimeSnapshot} from '../shared/contracts.js';
import {ControlPlaneError, isAccessLoss, type CountReview, type DeviceAuthorization, type HomeAssistantLightCandidate, type LocalPauseTarget, type HttpControlPlaneClient, type ManagedHomeClient} from './services/control-plane.js';

function householdDetails(h: AccountHousehold) {
  return ['Household ' + h.id, ...h.properties.map(p =>
    `${p.name} · ${p.id} · controller ${p.paired ? 'paired' : 'unpaired'}`)].join('\n');
}

export type DesktopClient = ManagedHomeClient & Pick<HttpControlPlaneClient, 'registerOwner' | 'restartOwnerEnrollment' | 'signInFromDesktop' |
  'prepareAuthenticatorReplacement' | 'checkAuthenticatorReplacement' | 'replaceAuthenticator' | 'cancelAuthenticatorReplacement' |
  'account' | 'exportAccount' | 'revokeSession' | 'deleteAccount' | 'inviteMember' | 'householdAccess' | 'removeMember' | 'withdrawInvitation' |
  'retireLight' | 'acceptInvitation' | 'pairedPhones' | 'revokePhone' |
  'offlinePauseTargets' | 'reviewLocalPause' | 'localPause' |
  'resetUnreadableSession' | 'lastOpenedHome' | 'beginDesktopLogin' | 'readiness' | 'setWallSwitchReturn' | 'resumeAll'>;
type Fields = Readonly<Record<string, string>>;
export interface Input {
  key: string;
  label: string;
  kind?: 'secret' | 'multiline' | 'choice' | 'toggle';
  choices?: string[];
  initial?: string;
  optional?: boolean;
}
export interface Action {
  key: string;
  label: string;
  fields?: Input[];
  submit?: string;
  target?: string;
  confirm?: string;
  countReview?: CountReview;
  activationReview?: {worldRevision: number; edgeId: string};
}
export interface Row {
  id?: string;
  overrideMode?: LightRuntimeState['overrideMode'];
  title: string;
  detail?: string;
  actions?: Action[];
  columns?: string[];
  readings?: Reading[];
}
export interface Page {
  title: string;
  capturedSequence?: number;
  description?: string;
  rows?: Row[];
  actions?: Action[];
  healthy?: boolean;
  recovery?: boolean;
  localOnly?: boolean;
  expiresAtMs?: number;
  invitationFor?: string;
  correction?: {correctionId: string; sectionId: string; requestedCount: number; label: string; cleanupWarning?: string};
  pairingFor?: 'controller' | 'phone';
  retry?: Action;
  telemetry?: {
    current: boolean;
    edgeOnline: boolean;
    edge: string;
    mode: string;
    automation: string;
    revisions: string;
    review: string;
    issues: boolean;
    alert: string;
  };
}
interface Services {
  connect(endpoint: string): DesktopClient;
  saveAccount?(archive: string): Promise<string | undefined>;
  restoreEndpoint?(): Promise<string>;
  browse?(url: string): void;
  saveSnapshot?(archive: string): Promise<string | undefined>;
  saveDiagnostics?(): Promise<string | undefined>;
  alerts?(): {connectionNotifications: boolean; automationNotifications: boolean};
  settings?(key: string, target: string, fields: Fields): Promise<Page>;
  studioStream?(): RuntimeSnapshot | undefined;
  guide(open: boolean): Promise<string>;
  stopGuide(): Promise<void>;
  diagnostics(): Promise<{description: string; healthy: boolean}>;
  readonly studioVersion?: string;
  openModel(home: string, endpoint: string): Promise<void>;
}

const field = (key: string, label: string, options: Omit<Input, 'key' | 'label'> = {}): Input => ({key, label, ...options});
const secret = (key: string, label: string): Input => field(key, label, {kind: 'secret'});
const choice = (key: string, label: string, choices: string[], initial = choices[0]): Input =>
  field(key, label, {kind: 'choice', choices, ...(initial ? {initial} : {})});
const action = (key: string, label: string, options: Omit<Action, 'key' | 'label'> = {}): Action => ({key, label, ...options});
function returnField(light: LightRuntimeState, wallSwitch = false): Input {
  const options = returnChoices(light.managed, light.zoneIds.length > 0);
  const policy = wallSwitch ? light.wallSwitchReturn ?? 'manual' : 'manual';
  return choice('returnToAuto', wallSwitch ? 'After a wall switch' : 'Return to Auto',
    options.map(key => returnLabels[key]), returnLabels[options.includes(policy) ? policy : 'manual']);
}

function returnPolicy(value: string | undefined): AutoReturn {
  const policy = autoReturns.find(option => value === option || value === returnLabels[option]);
  if (!policy) throw new Error('Choose when this light should return to Auto.');
  return policy;
}
const email = field('email', 'Email');
const password = secret('password', 'Password');
const code = secret('code', 'Authenticator or recovery code');
const view = (title: string, description: string, actions: Action[] = []): Page => ({title, description, actions});
const homeNav = [
  action('overview', 'Overview'), action('live', 'Live status'), action('edge', 'Property edge'), action('lights', 'Lights'),
  action('cameras', 'Cameras'), action('occupancy', 'Occupancy'),
];
const accountNav = action('account', 'Account');
const localCoordinators = ['http://127.0.0.1:8787', 'http://localhost:8787'];
const privateStackSignIn = 'For the private stack, choose Sign in or Create an account. Browser approval needs a matching server address.';
const homesNav = action('homes', 'Properties');
const stopCapture = 'Local camera capture can continue after release. Stop the old controller service separately to end capture.';
const settingsNav = action('settings', 'Settings');
const toolsNav = action('tools', 'Application');
const readOnly = new Set(['start', 'account', 'identity', 'sessions', 'reviewDeletion', 'reviewLocalPause', 'homes', 'overview', 'live',
  'edge', 'phones', 'lights', 'fixture', 'cameras', 'occupancy', 'readiness']);

function readinessPage(snapshot: RuntimeSnapshot, report: ActivationReadiness): Page {
  const codes = new Set(report.blockers);
  if (!report.activeLease) codes.add('edge_lease_inactive');
  const rows = Array.from(codes, code => {
    const actions: Action[] = [];
    const details: string[] = [];
    for (const {kind, id, code: problem} of report.affected ?? []) {
      if (problem !== code) continue;
      const label = kind === 'camera' ? snapshot.cameras.find(item => item.id === id)?.name
        : kind === 'light' ? snapshot.lights.find(item => item.id === id)?.displayName
        : kind === 'section' ? snapshot.occupancy.find(item => item.sectionId === id)?.name : undefined;
      if (label) {
        const key = kind === 'camera' ? 'cameras' : kind === 'light' ? 'lights' : 'occupancy';
        actions.push(action(key, 'Review ' + label, {target: id}));
      }
      details.push((label ?? kind.replaceAll('_', ' ')) + ' · ' + id);
    }
    return {title: activationStep(code), detail: details.join('\n'), actions};
  });
  const result = report.canActivate
    ? 'No blockers at this check. An Owner still confirms activation and the controller checks again.'
    : rows.length ? 'Review the items below, then check again.' : 'Activation is unavailable. Refresh Overview and check again.';
  return {title: 'Activation checks',
    description: `Coordinator · ${snapshot.home.name} · World ${report.worldRevision} · Configuration ${report.configRevision}\n${result}`,
    rows, actions: [action('readiness', 'Check again'), action('overview', 'Overview')]};
}

export function desktopEndpoint(input: string): string {
  const url = new URL(input);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
    throw new Error('Use an HTTPS control-plane address, or HTTP on localhost for development.');
  }
  return url.href.replace(/\/+$/u, '');
}

function required(input: Fields, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error('Complete all required fields.');
  return value;
}

function localObservation(value: string | null | undefined) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'never';
}

function cameraDetail(camera: CameraStatus): string {
  const calibration = !camera.calibrated ? 'uncalibrated' : camera.eyeCalibrated ? 'eye height calibrated'
    : camera.eyeCalibrated === false ? 'floor only' : 'eye height unconfirmed';
  const issue = camera.state === 'online' ? undefined : cameraAdvice(camera.healthIssue);
  const processing = camera.cloudInferenceActive == null ? 'Processing unknown' : camera.cloudInferenceActive
    ? 'Processing in cloud' : camera.state === 'online' ? 'Processing locally' : 'Cloud processing inactive';
  return `${camera.id} · ${camera.sourceKind}/${camera.profile} · ${camera.inferenceFps} fps · Last frame: ${localObservation(camera.lastFrameAt)}` +
    `\n${camera.state.replaceAll('_', ' ')} · ${calibration} · ${camera.calibrationStatus ?? 'no receipt'}${camera.calibrationError ? ' · ' + camera.calibrationError : ''}` +
    `\nCloud permission ${camera.cloudInferenceEnabled ? 'on' : 'off'} · ${processing}` +
    `\nLast health report: ${localObservation(camera.lastHealthAt)}` +
    (issue ? ` · ${issue.label}\n${issue.action}` : '');
}

function retirementIssue({home, edge, configRevision}: RuntimeSnapshot, light: LightRuntimeState) {
  if (light.managed !== false || light.zoneIds.length || !light.entityId) {
    return 'To retire this selection, turn off management and remove all zone assignments.';
  }
  if (light.overrideMode !== 'auto' || light.overrideId !== undefined || light.overrideUntil !== undefined) {
    return 'Resume Auto to release the override before retiring this selection.';
  }
  if (!edge.id || edge.state !== 'online' || edge.online === false || home.lifecycle !== 'shadow' ||
      home.appliedLifecycle !== 'shadow' || home.lifecycleStatus !== 'applied' || home.appliedConfigRevision !== configRevision) {
    return 'To retire this selection, wait for the controller to confirm Shadow and the latest settings.';
  }
  return undefined;
}

function lightDetail(light: LightRuntimeState): string {
  return [
    `Reported ${light.reportedState} · Desired ${light.desiredOn ? 'on' : 'off'} · ${light.connected ? 'connected' : 'disconnected'}`,
    `${light.overrideMode} · ${light.classification} · ${light.managed ? 'managed' : 'unmanaged'}`,
    ...(light.overrideMode === 'auto' ? [] : [returnDescription(light.overrideUntil)]),
    'After a wall switch · ' + returnLabels[light.wallSwitchReturn ?? 'manual'],
    `Fixture: ${light.id} · ${light.entityId}`, `Reason: ${light.lastReason ?? 'none'}`,
    `Zones: ${light.zoneIds.join(', ') || 'unassigned'} · Last observed: ${localObservation(light.observedAt)}`,
  ].join('\n');
}

function signInRow(session: AccountSession, title: string): Row {
  const detail = 'Signed in ' + new Date(session.createdAt).toLocaleString() + '\nExpires ' + new Date(session.expiresAt).toLocaleString();
  return {title, detail,
    actions: session.current ? [] : [action('revokeSession', 'Sign out device', {target: session.id,
      confirm: 'End this coordinator session? ' + title + '\n' + detail + '\nLocal phone pairings stay active.'})]};
}

export function modeDescription(home: HomeSummary): string {
  const applied = home.appliedLifecycle ?? 'unconfirmed';
  const receipt = home.lifecycleStatus ?? 'unconfirmed';
  const reason = home.lifecycleError ? ` · ${home.lifecycleError.replaceAll('_', ' ')}` : '';
  return `Controller ${applied} · Requested ${home.lifecycle} (${receipt})${reason}`;
}

export class DesktopWorkspace {
  #client: DesktopClient;
  #roster: HouseholdAccess | undefined;
  #retirement: {token: string; snapshot: RuntimeSnapshot; light: LightRuntimeState} | undefined;
  #home: HomeSummary | undefined;
  #signedIn = false;
  #accessLoss: ControlPlaneError | undefined;
  #restored = false;
  #snapshot: RuntimeSnapshot | undefined;
  #fixturePicker: {snapshot: RuntimeSnapshot; choices: Map<string, HomeAssistantLightCandidate>} | undefined;
  #device: {authorization: DeviceAuthorization; expiresAt: number} | undefined;
  #subscription: HomeLiveSubscription | undefined;
  #connection: HomeLiveConnectionState = 'stopped';
  #alert = '';
  #lastUpdate = '';
  #listening = false;
  #onlyIssues = false;
  #streamLoss: ControlPlaneError | undefined;
  #streamGeneration = 0;
  readonly #offline = new Map<string, LocalPauseTarget>();
  #review: {id: string; target: LocalPauseTarget; revision: number; deadline: number} | undefined;
  readonly #pauses = new Map<string, {edgeId: string; revision: number; eventSequence: number}>();
  get selected() { return this.#home; }
  get signedIn() { return this.#signedIn; }
  get lastSnapshot() {
    return this.#snapshot?.homeId === this.#home?.id ? this.#snapshot : undefined;
  }
  constructor(endpoint: string, private readonly services: Services) {
    this.#client = services.connect(desktopEndpoint(endpoint));
  }

  close() {
    this.#offline.clear();
    this.#review = undefined;
    ++this.#streamGeneration;
    this.#subscription?.stop();
    this.#subscription = undefined;
    this.#listening = false;
    this.#onlyIssues = false;
    this.#alert = '';
    this.#device = undefined;
  }

  takeStreamLoss() {
    const loss = this.#streamLoss;
    this.#streamLoss = undefined;
    return loss;
  }

  livePage(): Page | undefined {
    const snapshot = this.lastSnapshot;
    if (!this.#listening || !snapshot) return;
    const connection = this.#connection === 'live' ? 'Live' : 'Last known · ' + this.#connection;
    const {count, rows} = liveGroups(snapshot, this.#onlyIssues);
    const pause = this.pendingLocalPause(snapshot.home, snapshot.edge.id);
    const actionLabel = pause !== null ? 'Local Shadow · Awaiting sync'
      : 'Controller mode · ' + (snapshot.appliedLifecycle ?? 'Unconfirmed');
    return {title: 'Live status', description: connection + ' · Received ' + this.#lastUpdate,
    telemetry: {
      current: this.#connection === 'live', edgeOnline: snapshot.edge.state === 'online',
      edge: 'Edge ' + snapshot.edge.state, mode: 'Requested ' + snapshot.lifecycle.toUpperCase(), automation: actionLabel,
      revisions: `World ${snapshot.worldRevision}   ·   Config ${snapshot.configRevision}   ·   Event ${snapshot.eventSequence}`,
      review: count ? count + ' to review' : 'No flagged readings', issues: count > 0, alert: this.#alert,
    },
    actions: [action('filterLive', this.#onlyIssues ? 'Show all' : 'Issues only'), action('live', 'Refresh'),
      action('exportSnapshot', 'Save status JSON',
      {confirm: 'Save a private copy of property, fixture and occupancy data on this computer?'})],
    rows};
  }

  async #watch(id: string) {
    // Reuse Studio's subscription even when the coordinator is temporarily unreachable.
    if (this.services.studioStream) {
      if (this.services.studioStream()?.homeId !== id) await this.#runtime(id);
      return view('Live status', '', [action('exportSnapshot', 'Save status JSON',
        {confirm: 'Save the current device and occupancy readings on this computer?'})]);
    }
    const snapshot = await this.#runtime(id);
    const generation = ++this.#streamGeneration;
    this.#subscription?.stop();
    this.#alert = '';
    this.#lastUpdate = new Date().toLocaleTimeString();
    this.#connection = 'connecting';
    this.#listening = true;
    const current = () => generation === this.#streamGeneration && this.#home?.id === id;
    this.#subscription = this.#client.streamHome(id, snapshot, {
      onState: state => { if (current()) this.#connection = state; },
      onError: error => {
        if (!current() || !isAccessLoss(error)) return;
        this.#streamLoss = error;
        this.accessLost(error);
      },
      onSnapshot: next => {
        if (!current() || id !== next.homeId) return;
        const last = this.#snapshot;
        const alerts = this.services.alerts?.();
        if (last && alerts?.connectionNotifications && last.edge.state !== next.edge.state) {
          this.#alert = 'Edge connection changed to ' + next.edge.state + '.';
        }
        if (last && alerts?.automationNotifications && last.appliedLifecycle !== next.appliedLifecycle) {
          this.#alert = 'Controller mode · ' + (next.appliedLifecycle ?? 'Unconfirmed');
        }
        this.#lastUpdate = new Date().toLocaleTimeString();
        this.#snapshot = next;
      },
    });
    const page = this.livePage();
    if (!page) throw new Error('Reopen Live status to review this property.');
    return page;
  }

  recordLocalPause(homeId: string, edgeId: string, revision: number, eventSequence = 0): void {
    this.#pauses.set(homeId, {edgeId, revision, eventSequence});
  }

  // A queued cloud edit can reserve the same revision as an offline pause.
  // Only applied evidence from this controller can supersede its receipt.
  pendingLocalPause(home: HomeSummary, edgeId?: string | null): number | null {
    const pause = this.#pauses.get(home.id);
    if (!pause) return null;
    // A delayed HTTP read can still name an earlier controller or role.
    if (!Number.isSafeInteger(home.eventSequence) || home.eventSequence < pause.eventSequence) return pause.revision;
    pause.eventSequence = home.eventSequence;
    const applied = home.appliedConfigRevision;
    const mode = home.appliedLifecycle;
    const confirmed = applied != null && Number.isSafeInteger(applied) && applied <= home.configRevision &&
      ((applied === pause.revision && mode === 'shadow') ||
        (applied > pause.revision && (mode === 'active' || mode === 'shadow' || mode === 'draft' || mode === 'degraded')));
    if (confirmed || home.role !== 'owner' || (edgeId !== undefined && edgeId !== pause.edgeId)) {
      this.#pauses.delete(home.id);
      return null;
    }
    return pause.revision;
  }

  async request(key: string, home: string, target: string, input: Fields) {
    const loss = this.takeStreamLoss();
    if (loss) throw loss;
    if (home !== (this.#home?.id ?? '')) throw new Error('The selected property changed. Reopen Properties.');
    if (key !== 'add') this.#fixturePicker = undefined;
    if (key !== 'retireLight') this.#retirement = undefined;
    if (key !== 'withdrawInvitation' && key !== 'removeMember') this.#roster = undefined;
    if (key !== 'reviewLocalPause' && key !== 'confirmLocalPause') this.#offline.clear();
    if (key !== 'confirmLocalPause') this.#review = undefined;
    if (key === 'server' || key === 'logout') this.#snapshot = undefined;
    if (!this.#restored && this.services.restoreEndpoint && (key === 'start' || key === 'account')) {
      const endpoint = desktopEndpoint(await this.services.restoreEndpoint());
      if (endpoint !== this.#client.endpoint) this.#client = this.services.connect(endpoint);
      this.#restored = true;
    }
    if (key !== 'deviceComplete') this.#device = undefined;
    const priorLoss = this.#accessLoss;
    try {
      const page = await this.#page(key, target, input);
      if (priorLoss === this.#accessLoss) {
        if (!this.services.studioStream && target && ['cameras', 'lights', 'occupancy'].includes(key)) {
          const match = page.rows?.find(row => row.id === target);
          page.rows = match ? [match] : [];
          page.description = match ? '' : 'This item is no longer available. Return to live status for current readings.';
          page.actions = [action('live', 'Back to live status', this.#onlyIssues ? {target: 'issues'} : {}), action(key, 'Show all')];
        }
        if (this.#listening && key !== 'live' && key !== 'filterLive') this.close();
        return this.#response(page);
      }
    } catch (error) {
      if (priorLoss === this.#accessLoss && this.services.studioStream && this.#signedIn && !this.lastSnapshot &&
          ['start', 'homes', 'select', 'overview'].includes(key)) {
        const id = key === 'select' ? target : key === 'overview' ? home : undefined;
        const targets = await this.#client.offlinePauseTargets(error, id);
        if (targets.length && priorLoss === this.#accessLoss) {
          this.#home = undefined;
          this.#snapshot = undefined;
          return this.#response({
            title: 'Coordinator unavailable', localOnly: true,
            description: 'Check a bound controller to pause automation. Only properties last verified as Owner on this computer are listed. ' +
              'Changes to your access cannot be checked offline.',
            actions: [homesNav, accountNav],
            rows: targets.map(item => ({title: item.name, detail: item.homeId + ' · Controller ' + item.edgeId,
              actions: [this.#reviewAction(item)]})),
          });
        }
      }
      if (priorLoss === this.#accessLoss) throw error;
    }
    // A live access denial wins over any older pending read or form.
    this.#streamLoss = undefined;
    this.accessLost(this.#accessLoss);
    throw this.#accessLoss;
  }

  accessLost(error: unknown) {
    if (!isAccessLoss(error)) return undefined;
    this.#fixturePicker = undefined;
    const propertyOnly = error.code === 'home_access_lost';
    this.close();
    this.#accessLoss = error;
    if (this.#home) this.#pauses.delete(this.#home.id);
    this.#home = undefined;
    this.#snapshot = undefined;
    if (propertyOnly) return this.#response(view('Property unavailable', error.message, [homesNav, accountNav]));
    this.#signedIn = false;
    this.#pauses.clear();
    const options = error.code === 'session_cleanup_failed'
      ? [action('logout', 'Sign out and reset session', {confirm: 'Clear the protected desktop session on this device?'})]
      : [accountNav];
    return this.#response(view('Session ended', error.message, options));
  }

  failure(error: unknown, request?: {key: string; home: string; target: string}) {
    const lost = this.accessLost(error);
    if (lost) return {...lost, failed: true};
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Request failed.';
    if (error instanceof UnreadableSessionError) {
      this.close();
      this.#snapshot = undefined;
      this.#home = undefined;
      this.#signedIn = false;
      this.#pauses.clear();
      return this.#response({title: 'Check local session', description: message, recovery: true, actions: [accountNav,
        action('resetSession', 'Reset local session', {confirm:
          'Remove the unreadable login and local controller bindings on this computer? This cannot sign out the old session on the server.'})]});
    }
    if (request?.key === 'deviceComplete' && this.#device) {
      const temporary = !(error instanceof ControlPlaneError) || error.statusCode >= 500 ||
        error.statusCode === 408 || error.statusCode === 429;
      if (temporary && Date.now() < this.#device.expiresAt) {
        // A retry keeps the original approval screen and never requests a second code.
        const retry = action('deviceComplete', 'Try again');
        const hint = error instanceof ControlPlaneError && error.code === 'device_login_timeout'
          ? 'Still waiting for approval. Finish in your browser, then try again.'
          : `${message} Try again with the same code.`;
        return {...this.#response({...view('Approval pending', hint, [retry, accountNav]), retry}), failed: true};
      }
      this.#device = undefined;
    }
    const remoteLogout = error instanceof ControlPlaneError && error.code === 'logout_failed';
    const denied = error instanceof ControlPlaneError && [401, 403, 404].includes(error.statusCode);
    const retry = !denied && request && request.home === (this.#home?.id ?? '') && readOnly.has(request.key)
      ? action(request.key, 'Try again', {target: request.target})
      : request?.key === 'select' && request.target === this.#home?.id && !denied
        ? action('overview', 'Retry overview') : undefined;
    const actions = retry ? [retry, ...(retry.key === 'account' ? [] : [accountNav])] : [accountNav];
    if (!remoteLogout && (request?.key === 'logout' || request?.key === 'account' ||
        (request?.key === 'start' && !this.#signedIn))) {
      actions.push(action('logout', 'Sign out and reset session', {confirm: 'Clear the protected desktop session on this device?'}));
    }
    const page = view(remoteLogout ? 'Signed out on this computer' : 'Action needs attention', message, actions);
    if (retry) page.retry = retry;
    return {...this.#response(page), failed: true};
  }

  #response(page: Page) {
    return {...page, role: this.#home?.role, revision: this.#home?.configRevision, signedIn: this.#signedIn, endpoint: this.#client.endpoint, home: this.#home?.id ?? '', homeName: this.#home?.name ?? '',
      navigation: [...(this.#signedIn ? [homesNav] : []), ...(this.#home ? homeNav : []), accountNav, this.services.settings ? settingsNav : toolsNav]};
  }

  async #page(key: string, target: string, input: Fields): Promise<Page> {
    const client = this.#client;
    switch (key) {
      case 'start':
        this.#signedIn = await client.authenticated();
        return this.#signedIn ? this.#properties(!!this.services.studioStream) : this.#account();
      case 'account': return this.#account();
      case 'reviewLocalPause': return this.#reviewPause(target);
      case 'confirmLocalPause': return this.#confirmPause(target);
      case 'device': {
        const authorization = await client.beginDesktopLogin();
        const url = new URL(authorization.verificationUri);
        // A private stack advertises its controller gateway. Never open that
        // address on behalf of the desktop or send the approval to another origin.
        if (localCoordinators.includes(client.endpoint) && url.origin !== client.endpoint &&
            (url.href === 'https://127.0.0.1:8789/device' || localCoordinators.some(origin => url.href === origin + '/device'))) {
          return this.#account(true);
        }
        if (url.origin !== new URL(client.endpoint).origin || url.username || url.password || url.search || url.hash ||
            url.href !== client.endpoint + '/device' || url.href.includes(authorization.deviceCode)) {
          throw new Error('The sign-in link points to another server. Check your server address.');
        }
        this.#device = {authorization, expiresAt: Date.now() + authorization.expiresIn * 1000};
        (this.services.browse ?? openBrowser)(url.href);
        return view('Approve this computer', 'Enter ' + authorization.userCode + ' at ' + url.href +
          '. Only approve a request you started. Return here when the browser confirms.', [
          action('deviceComplete', 'Finish sign-in'), accountNav]);
      }
      case 'deviceComplete': {
        const seconds = this.#device ? (this.#device.expiresAt - Date.now()) / 1000 : 0;
        if (!this.#device || seconds <= 0) {
          this.#device = undefined;
          throw new Error('Return to Account and request a fresh sign-in code.');
        }
        await client.pollDeviceLogin(this.#device.authorization, Math.min(10, seconds));
        this.#device = undefined;
        this.#pauses.clear();
        this.#signedIn = true;
        return view('Signed in', client.endpoint, [homesNav]);
      }
      case 'identity': {
        const user = await client.account();
        return {title: user.email, description: 'Review your households, download a private copy of your activity or manage sign-ins.',
          actions: [action('sessions', 'Active sessions'), action('prepareReplacement', 'Replace authenticator', {
            confirm: 'Show a private setup key and new recovery codes for ' + user.email + '? This replaces any unfinished setup in this session. Your current authenticator still works until you confirm.',
          }), action('exportAccount', 'Export personal data', {
            target: user.review, confirm: 'Save your email, memberships, session dates and retained activity as a private JSON file? Store it somewhere safe.',
          }), action('acceptInvite', 'Accept invitation', {fields: [secret('invitation', 'One-time invitation')],
            confirm: 'Accept access to all current and future properties in this household? ' +
              'An Owner invitation grants full control. Otherwise, existing members keep their role.'}),
          action('reviewDeletion', 'Review account deletion')],
          rows: user.households.map(h => ({id:h.id, title: h.name + ' · ' + h.role,
            detail: householdDetails(h),
            actions: h.role === 'owner' ? [
              action('create', 'Create property here', {target: h.id, fields: [field('name', 'Property name')],
                confirm: `Create an empty draft in ${h.name} (${h.id})?`}),
              action('inviteMember', 'Invite member', {target: h.id,
                fields: [email, choice('role', 'Household role', ['Viewer', 'Manager'])],
                confirm: `Invite this person to all current and future properties in ${h.name} (${h.id})?\n` +
                  'Viewers can read property and device status. Managers can control lights, configure devices, map and correct occupancy.\n' +
                  'Existing members keep their role.'}),
              action('householdAccess', 'Manage access', {target: h.id}),
              action('inviteOwner', 'Invite Owner', {target: h.id, fields: [email],
                confirm: `Give this person full Owner control of all current and future properties in ${h.name} (${h.id})?\n` +
                  'Accepting this invitation replaces any Viewer or Manager role and lets them manage access and activate automation.'}),
            ] : []}))};
      }
      case 'prepareReplacement': {
        const setup = await client.prepareAuthenticatorReplacement();
        const target = setup.replacementId;
        return {title: 'Set up your new authenticator', expiresAtMs: Date.parse(setup.expiresAt),
          description: 'New authenticator setup key\n' + setup.totpSecret +
            '\n\nSave these new recovery codes offline before confirming. They are shown only here.\n' +
            setup.recoveryCodes.join('\n') + '\n\nEnter the key in your new authenticator. Keep the current entry until confirmed.' +
            '\nSetup expires ' + new Date(setup.expiresAt).toLocaleString() + '.',
          actions: [action('confirmReplacement', 'Confirm replacement', {
            target, fields: [password, secret('code', 'Current authenticator or unused recovery code'),
              secret('newCode', 'Code from the new authenticator')],
            confirm: 'Have you saved the new recovery codes? Confirming replaces your current key and codes and ends your other coordinator sessions. Local phone pairings stay active.',
          }), action('cancelReplacement', 'Cancel replacement', {target})]};
      }
      case 'cancelReplacement': {
        const cancelled = await client.cancelAuthenticatorReplacement(target);
        return view(cancelled ? 'Replacement cancelled' : 'Cancellation unconfirmed',
          cancelled ? 'Your current authenticator and recovery codes still work.'
            : 'The setup was closed on this device. Unconfirmed keys expire after ten minutes. Keep your current authenticator and codes.',
          [action('identity', 'Account details')]);
      }
      case 'confirmReplacement': case 'checkReplacement': {
        const outcome = key === 'checkReplacement' ? await client.checkAuthenticatorReplacement(target)
          : await client.replaceAuthenticator(target, required(input, 'password'), required(input, 'code'), required(input, 'newCode'));
        const details = action('identity', 'Account details');
        if (outcome === 'expired') return view('Setup expired or changed',
          'Reopen Account details to request a new setup key. Keep both sets of codes if another confirmation is pending.', [details]);
        if (outcome === 'unconfirmed') return view('Replacement unconfirmed',
          'Keep both sets of codes. Check again when connected before signing out or starting another replacement.',
          [action('checkReplacement', 'Check replacement', {target}), details]);
        return view('Authenticator replaced',
          'Use the new authenticator and recovery codes. Your old key and codes no longer work. Other coordinator sessions ended. ' +
          'This sign-in and local phone pairings stay active. Review Controller → Paired phones separately.',
          [action('sessions', 'Active sessions'), details]);
      }
      case 'sessions': {
        const user = await client.account();
        const {current, others} = sessionReview(user.sessions);
        const summary = others.length === 1 ? '1 other session' : `${others.length} other sessions`;
        return {title: 'Active sessions', description: user.email + ' · ' + summary +
          '\nCoordinator sign-ins only. Session types are reported by the client. ' +
          'For a lost or retired phone, also revoke its local sessions in each property under Controller → Paired phones.',
          actions: [action('sessions', 'Refresh sessions'), action('identity', 'Account details')],
          rows: [...(current ? [signInRow(current, 'This device · ' + current.client)] : []),
            ...others.map(({session, clientNumber, clientCount}) => signInRow(session,
              clientCount > 1 ? `${session.client} · ${clientNumber} of ${clientCount}` : session.client))]};
      }
      case 'revokeSession':
        await client.revokeSession(target);
        return view('Coordinator session ended', 'Check Controller → Paired phones separately to revoke local access.',
          [action('sessions', 'Active sessions')]);
      case 'exportAccount': {
        if (!this.services.saveAccount) throw new Error('Open the desktop application to save an export.');
        const saved = await this.services.saveAccount(await client.exportAccount(target));
        return view(saved ? 'Personal data saved' : 'Export cancelled', saved ?? 'No file was written.', [action('identity', 'Account details')]);
      }
      case 'inviteOwner':
      case 'inviteMember': {
        const role = key === 'inviteOwner' ? 'owner' : input.role === 'Manager' ? 'manager'
          : input.role === 'Viewer' ? 'viewer' : undefined;
        if (!role) throw new Error('Choose a Viewer or Manager role. Owner access requires a separate invitation.');
        const offer = await client.inviteMember(target, required(input, 'email'), role);
        const expiresAtMs = Date.parse(offer.expiresAt);
        const actions = [action('householdAccess', 'Manage access', {target}), action('identity', 'Account details')];
        if (expiresAtMs <= Date.now()) {
          return view('Invitation expired', 'This invitation has expired. Review access before sending a new one.', actions);
        }
        return {title: 'Private invitation', invitationFor: target, expiresAtMs, actions,
          description: [offer.invitationCode, offer.email + ' · ' + role + ' · Household ' + target,
            'Expires ' + new Date(expiresAtMs).toLocaleString() + '. Share this code privately with the recipient.',
            'Accept in Account details with the invited address. This view closes after ten minutes.'].join('\n')};
      }
      case 'acceptInvite': {
        const accepted = await client.acceptInvitation(required(input, 'invitation'));
        return view('Invitation accepted', 'Household ' + accepted.householdId + ' · ' + accepted.role,
          [action('identity', 'Account details'), homesNav]);
      }
      case 'householdAccess': {
        const access = await client.householdAccess(target);
        this.#roster = access;
        const household = access.name + ' (' + target + ')';
        const now = Date.now();
        const invitations = access.invitations.filter(i => Date.parse(i.expiresAt) > now);
        const byRecipient = new Map<string, string[]>();
        for (const offer of invitations) {
          const offers = byRecipient.get(offer.email) ?? [];
          offers.push(offer.role + ' invitation · Expires ' + new Date(offer.expiresAt).toLocaleString());
          byRecipient.set(offer.email, offers);
        }
        return {title: 'Manage access', description: household +
          '\nRemoving a member leaves their account and separate local phone grants intact. Manage paired phones per property.',
          actions: [action('householdAccess', 'Refresh access', {target}), action('identity', 'Account details')],
          rows: [
            ...access.members.map(m => ({id: 'member/' + m.userId, title: m.email,
              detail: 'Member · ' + m.role,
              actions: m.role === 'owner' ? [] : [action('removeMember', 'Remove member', {
                target: access.review + '/' + m.userId,
                confirm: ['Remove ' + m.email + ' (' + m.role + ') from every property in ' + household + '?',
                  byRecipient.has(m.email) && 'This also withdraws the following offers.',
                  ...(byRecipient.get(m.email) ?? []),
                  'Other households are unchanged. Separately paired phones will retain local access.',
                ].filter(Boolean).join('\n'),
              })]})),
            ...invitations.map(i => ({
              id: 'offer/' + i.invitationId, title: i.email, detail: 'Invitation · ' + i.role +
                ' · Expires ' + new Date(i.expiresAt).toLocaleString(),
              actions: [action('withdrawInvitation', 'Withdraw invitation', {
                target: access.review + '/' + i.invitationId,
                confirm: 'Withdraw the ' + i.role + ' invitation for ' + i.email + ' to ' + household + '?\n' +
                  'Expires ' + new Date(i.expiresAt).toLocaleString() + '. Existing membership stays unchanged.',
              })],
            })),
          ]};
      }
      case 'withdrawInvitation':
      case 'removeMember': {
        const access = this.#roster;
        const changed = 'Review current household access again before making this change.';
        if (!access) throw new Error(changed);
        const {householdId, review} = access;
        const actions = [action('householdAccess', 'Review access', {target: householdId}), action('identity', 'Account details')];
        if (key === 'withdrawInvitation') {
          const offer = access.invitations.find(i => review + '/' + i.invitationId === target);
          if (!offer || Date.parse(offer.expiresAt) <= Date.now()) throw new Error(changed);
          await client.withdrawInvitation(householdId, offer.invitationId, review);
          this.#roster = undefined;
          return view('Invitation withdrawn', 'The invitation for ' + offer.email + ' can no longer be used.', actions);
        }
        const member = access.members.find(m => review + '/' + m.userId === target);
        if (!member || member.role === 'owner') throw new Error(changed);
        await client.removeMember(householdId, member.userId, review);
        this.#roster = undefined;
        return view('Member removed', member.email + ' no longer has account access to ' + access.name +
          '. Check paired phones separately for each property.', actions);
      }
      case 'reviewDeletion': {
        const user = await client.account();
        const removed = user.households.filter(h => h.outcome === 'remove');
        const names = removed.map(h => [`${h.name} (${h.id})`, ...h.properties.map(p => `${p.name} (${p.id})`)].join(' · '));
        const actions = [action('identity', 'Back to account')];
        if (!deletionBlocked(user)) actions.push(action('deleteAccount', 'Delete account permanently', {
          target: user.review, fields: [field('email', 'Type your account email'), password, code],
          confirm: ['Permanently delete ' + user.email + ' and sign out every session?',
            ...(names.length ? ['These households and properties will also be removed', ...names] : [])].join('\n'),
        }));
        return {title: 'Review account deletion', actions,
          description: 'All sessions and invitations end. Export your data first. Shared properties stay with their other Owners. Local files and controller data remain on their devices.',
          rows: user.households.map(h => ({id:h.id, title: h.name, detail: householdImpact(h) + '\n' + householdDetails(h)}))};
      }
      case 'deleteAccount': {
        const {cleanupPending} = await client.deleteAccount(target, required(input, 'email'), required(input, 'password'), required(input, 'code'));
        this.#pauses.clear();
        this.#home = undefined;
        this.#snapshot = undefined;
        this.#signedIn = false;
        return view('Account deleted', cleanupPending
          ? 'All sessions ended. Unlock the credential store and reopen Account to remove local credentials.'
          : 'All coordinator sessions have ended.', [accountNav]);
      }
      case 'server': {
        const endpoint = desktopEndpoint(required(input, 'endpoint'));
        this.#client = this.services.connect(endpoint);
        this.#restored = true;
        this.#pauses.clear();
        this.#home = undefined;
        this.#signedIn = false;
        return this.#account();
      }
      case 'register': case 'restartEnrollment': {
        const address = required(input, 'email');
        const pass = required(input, 'password');
        if (key === 'register' && pass.length < 12) throw new Error('Use at least 12 characters for the password.');
        const result = key === 'register' ? await client.registerOwner(address, pass, required(input, 'household'))
          : await client.restartOwnerEnrollment(address, pass);
        return view(key === 'register' ? 'Enroll your authenticator' : 'Replace your authenticator setup key',
          `Authenticator setup key\n${result.totpSecret}\n\nSave your single-use recovery codes offline\n${result.recoveryCodes.join('\n')}`,
          [action('verify', 'Verify enrollment', {fields: [field('email', 'Email', {initial: address}), password, secret('code', 'Authenticator code')]})]);
      }
      case 'login': case 'verify':
        await client.signInFromDesktop(required(input, 'email'), required(input, 'password'), required(input, 'code'), key === 'verify');
        this.#pauses.clear();
        this.#signedIn = true;
        return view('Signed in', client.endpoint, [homesNav]);
      case 'resetSession':
        await client.resetUnreadableSession();
        this.#pauses.clear();
        this.#home = undefined;
        this.#snapshot = undefined;
        this.#signedIn = false;
        return view('Local session reset', 'Sign in again and check Active sessions to revoke the old login.', [accountNav]);
      case 'logout':
        try { await client.logout(); }
        catch (error) {
          if (error instanceof ControlPlaneError && error.code === 'logout_failed') throw error;
          throw new Error('Could not clear the saved sign-in on this computer. Check the credential store and try signing out again.');
        } finally { this.#pauses.clear(); this.#home = undefined; this.#signedIn = false; }
        return this.#account();
      case 'homes': return this.#properties();
      case 'create': {
        const entered = input.household?.trim();
        if (target && entered && target !== entered) throw new Error('The household changed. Choose the household again.');
        const householdId = target || entered;
        const snapshot = await client.createHome({name: required(input, 'name'), ...(householdId ? {householdId} : {})});
        this.#snapshot = snapshot;
        this.#home = snapshot.home;
        return snapshot.home.role === 'owner'
          ? view(snapshot.home.name, 'Draft property created. Pair a local controller to start mapping.', [action('pair', 'Generate edge code')])
          : view(snapshot.home.name, 'Draft property created. An Owner needs to pair its controller before setup can continue.', [action('overview', 'View property')]);
      }
      case 'select':
        this.#home = await client.selectHome(target);
        this.#snapshot = undefined;
        return this.#overview();
      case 'settings': case 'preferences': case 'reset': case 'exportPreferences':
      case 'importPreferences': case 'check': case 'install': case 'openInstaller':
      case 'cancelUpdate': case 'later': case 'releases': case 'whatsNew':
        if (!this.services.settings) throw new Error('Open Application in Studio to manage updates.');
        return this.services.settings(key, target, input);
      case 'tools': {
        const version = this.services.studioVersion ?? lumenVersion;
        const distribution = this.services.studioVersion
          ? 'Manage updates and the selected channel under Application in Studio.'
          : 'Choose a release channel and manage automatic checks in Settings.';
        return view('Application', `LumenSight Editor · ${channelName(runningChannel(version))} v${version}\n${client.endpoint}\n${distribution}`, [
          action('notes', 'What’s new'), ...(this.services.settings ? [settingsNav] : []),
          action('guide', 'Open operator guide'), action('guide-local', 'Get local link'), action('guide-stop', 'Stop guide'), action('doctor', 'Installation diagnostics'),
          action('bug', 'Report a bug'), action('idea', 'Suggest an improvement')]);
      }
      case 'notes': return view('What’s new in v' + (this.services.studioVersion ?? lumenVersion), runningNotes, [toolsNav]);
      case 'bug': case 'idea': {
        if (this.services.settings) return this.services.settings(key, target, input);
        const url = feedbackUrl(key, this.services.studioVersion ?? lumenVersion, 'Editor · ' + process.platform);
        openBrowser(url);
        return view('Help & feedback', 'Review the draft on GitHub before sending. Leave out property details, images, codes and credentials. If your browser did not open, visit the project’s Issues page or contact your Owner.', [toolsNav]);
      }
      case 'guide': case 'guide-local': return view('Operator guide', await this.services.guide(key === 'guide'),
        [action('guide', 'Reopen guide'), action('guide-stop', 'Stop guide')]);
      case 'guide-stop': await this.services.stopGuide(); return view('Operator guide', 'Guide stopped.', [this.services.settings ? settingsNav : toolsNav]);
      case 'doctor': return {title: 'Installation diagnostics', actions: [this.services.settings ? settingsNav : toolsNav,
        action('doctor', 'Check again'), ...(this.services.saveDiagnostics ? [
          action('saveDiagnostics', 'Save diagnostics JSON', {confirm: 'Save application version, platform and component readiness? This excludes paths, credentials and home data.'})] : [])],
        ...await this.services.diagnostics()};
      case 'saveDiagnostics': {
        if (!this.services.saveDiagnostics) throw new Error('Open Diagnostics before saving a report.');
        const file = await this.services.saveDiagnostics();
        return view(file ? 'Diagnostics saved' : 'Save cancelled', file ?? '', [action('doctor', 'Diagnostics')]);
      }
    }
    const selected = this.#home;
    if (!selected || !this.#signedIn) throw new Error('Sign in and select a property first.');
    const id = selected.id;
    const owner = selected.role === 'owner';
    const revision = input.reviewedRevision === undefined ? selected.configRevision : Number(input.reviewedRevision);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Reopen the property and review the latest changes.');
    const back = homeNav.filter(item => item.key === 'overview');
    switch (key) {
      case 'overview': return this.#overview();
      case 'readiness': {
        const snapshot = await this.#runtime(id);
        if (snapshot.home.role !== 'manager' && snapshot.home.role !== 'owner') {
          throw new Error('An Owner or Manager can check activation requirements.');
        }
        const report = await client.readiness(id, false);
        if (this.lastSnapshot !== snapshot || report.homeId !== id ||
            report.worldRevision !== snapshot.worldRevision || report.configRevision !== snapshot.configRevision) {
          throw new Error('The property changed. Refresh Overview and check again.');
        }
        return readinessPage(snapshot, report);
      }
      case 'live':
        if (target === 'issues') this.#onlyIssues = true;
        return this.#watch(id);
      case 'filterLive': {
        if (!this.#listening) throw new Error('Reopen Live status to review this property.');
        this.#onlyIssues = !this.#onlyIssues;
        const page = this.livePage();
        if (!page) throw new Error('Reopen Live status to review this property.');
        return page;
      }
      case 'exportSnapshot': {
        const snapshot = this.#listening ? this.lastSnapshot : this.services.studioStream?.();
        if (!snapshot || snapshot.homeId !== id || !this.services.saveSnapshot) throw new Error('Reopen Live status to refresh this property.');
        const file = await this.services.saveSnapshot(exportStatus(snapshot));
        return view(file ? 'Status saved' : 'Save cancelled', file ?? '', [action('live', 'Back to live status')]);
      }
      case 'model': await this.services.openModel(id, client.endpoint); return view(selected.name, 'Opening the property model in its own editor window.', back);
      case 'shadow': case 'active': {
        // Studio batches redraws. Its subscription may already have superseded the dialog.
        let worldRevision: number | undefined;
        if (key === 'active' && (this.services.studioStream || input.reviewedWorldRevision !== undefined)) {
          const latest = this.services.studioStream ? this.services.studioStream() : this.lastSnapshot;
          if (!owner || latest?.homeId !== id || latest.home.role !== 'owner' || this.#pauses.has(id) ||
              !latest.edge.id || latest.edge.id !== input.reviewedEdgeId || latest.edge.state !== 'online' ||
              !Number.isSafeInteger(latest.worldRevision) || latest.worldRevision < 0 ||
              String(latest.configRevision) !== input.reviewedRevision || String(latest.worldRevision) !== input.reviewedWorldRevision) {
            throw new Error('The property changed. Review activation again before continuing.');
          }
          worldRevision = latest.worldRevision;
        }
        const home = await client.setHomeLifecycle(key, id, revision, worldRevision);
        this.#home = home;
        return view(home.name, modeDescription(home), back);
      }
      case 'edge': {
        const {edge, home} = await this.#runtime(id);
        return view('Property edge', controllerDescription(edge), home.role === 'owner' ? [
          action('pair', 'Generate edge code'),
          action('bind', 'Bind local edge', {fields: [field('url', 'Local HTTPS address'), secret('token', 'Local edge token')]}),
          action('ha', 'Connect Home Assistant', {fields: [field('url', 'Home Assistant URL'), secret('token', 'Access token')]}),
          action('phone', 'Pair a phone'), action('phones', 'Paired phones'),
          action('release', 'Release edge', {confirm: `Release the controller for ${home.name} (${home.id})? ` +
            'This ends its authority to control lights and send cloud updates. ' + stopCapture})] : []);
      }
      case 'phones': {
        const phones = await client.pairedPhones(id);
        const counts = new Map<string, number>();
        let active = 0;
        for (const phone of phones) if (phone.active) {
          active++;
          counts.set(phone.deviceFingerprint, (counts.get(phone.deviceFingerprint) ?? 0) + 1);
        }
        return {title: 'Paired phones', description: phones.length
          ? `${active} active session${active === 1 ? '' : 's'} · ${counts.size} device fingerprint${counts.size === 1 ? '' : 's'}\n` +
            'These local controller sessions are separate from coordinator sign-ins. To retire a phone, revoke every active session with its device fingerprint. Check the fingerprint on the phone under Map → Local pairing.'
          : 'No phones have paired with this controller.',
          actions: [action('phones', 'Refresh'), action('edge', 'Controller')],
          rows: phones.sort((a,b) => Number(b.active) - Number(a.active)).map(phone => {
            const fingerprint = phone.deviceFingerprint.slice(0, 12);
            const related = counts.get(phone.deviceFingerprint) ?? 0;
            const status = phone.active ? 'Active' : phone.revokedAt ? 'Revoked' : 'Expired';
            const paired = new Date(phone.createdAt).toLocaleString();
            const expires = new Date(phone.revokedAt ?? phone.expiresAt).toLocaleString();
            return {title: `${status} · Phone ${fingerprint}`,
              detail: `Paired ${paired}\n` + (phone.revokedAt ? 'Revoked ' : phone.active ? 'Expires ' : 'Expired ') + expires +
                '\nDevice fingerprint ' + phone.deviceFingerprint +
                (phone.active && related > 1 ? `\n${related} active sessions for this fingerprint` : ''),
              actions: phone.active ? [action('revokePhone', 'Revoke access', {target: phone.sessionId,
                confirm: `Revoke the local session paired on ${paired} at ${selected.name}?\nDevice fingerprint ${phone.deviceFingerprint}\n` +
                  (related > 1 ? 'This phone has another active session. Review Paired phones again after revoking this one.'
                    : 'Pair it again to restore access.')})] : []};
          })};
      }
      case 'revokePhone':
        await client.revokePhone(id, target);
        return view('Phone access revoked', 'The controller ended this session. Check for other active sessions with the same fingerprint.', [action('phones', 'Paired phones')]);
      case 'pair': case 'phone': {
        const p = key === 'pair' ? await client.pairEdge(id, revision) : await client.createMobilePairing(id).catch((error: unknown) => {
          if (error instanceof ControlPlaneError && error.code === 'phone_requires_shared_address') return error;
          throw error;
        });
        if (p instanceof ControlPlaneError) return view('Use a shared controller address', p.message,
          [action('edge', 'Controller'), action('guide', 'Operator guide')]);
        if ('home' in p) this.#home = p.home;
        const expiresAtMs = Date.parse(p.expiresAt);
        if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
          return view('Pairing code unavailable', 'The code is expired or its expiry could not be verified. Check Controller before requesting a new code.',
            [action('edge', 'Controller')]);
        }
        const identity = 'edgeFingerprint' in p ? `\nLocal address: ${p.endpoint}\nFingerprint: ${p.edgeFingerprint}` +
          '\nEnter this exact address on the phone and compare the fingerprint before confirming.' : '';
        return {title:'One-time pairing code', pairingFor:key === 'pair' ? 'controller' : 'phone', expiresAtMs,
          description: `${p.pairingCode}\n${selected.name} · Expires ${new Date(expiresAtMs).toLocaleString()}${identity}`,
          actions:[action('edge', 'Done')]};
      }
      case 'bind': {
        const result = await client.connectLocalEdge(id, required(input, 'url'), required(input, 'token'));
        return view('Local edge bound', result.endpoint, back);
      }
      case 'ha': {
        const result = await client.configureHomeAssistant({baseUrl: required(input, 'url'), accessToken: required(input, 'token')}, id);
        return view('Home Assistant', result.state, back);
      }
      case 'release':
        this.#home = await client.releaseEdge(id, revision);
        this.#pauses.delete(id);
        return view('Controller released', stopCapture, back);
      case 'lights': {
        const snapshot = this.services.studioStream ? await this.#runtime(id) : undefined;
        const lights = snapshot?.lights ?? await client.listLights(id);
        const role = snapshot?.home.role ?? selected.role;
        const owner = role === 'owner', manage = role !== 'viewer';
        return {title: 'Lights', description: !owner && manage ? 'An Owner can select new fixtures from the local Home Assistant connection.' : lights.length ? '' : 'No fixtures selected.', actions: owner ? [action('candidates', 'Choose Home Assistant lights')] : [],
          ...(snapshot && {capturedSequence: snapshot.eventSequence}),
          rows: lights.map(l => ({id: l.id, overrideMode: l.overrideMode, title: l.displayName, detail: lightDetail(l),
            actions: manage ? [action('fixture', 'Manage fixture', {target: l.id})] : []}))};
      }
      case 'candidates': {
        const snapshot = await this.#runtime(id);
        if (snapshot.home.role !== 'owner' || !snapshot.edge.id) {
          throw new Error('An Owner must select lights from a paired controller.');
        }
        const result = await client.lightCandidates(id);
        if (this.lastSnapshot !== snapshot) throw new Error('The property changed. Review the light list again.');
        const enrolled = new Map(snapshot.lights.map(light => [light.entityId, light]));
        const choices = new Map<string, HomeAssistantLightCandidate>();
        const rows = result.lights.map(l => {
          const existing = enrolled.get(l.entityId);
          const detail = `${l.entityId} · Reported ${l.reportedState}`;
          if (existing) return {title: l.name, detail: detail + ' · Already added as ' + existing.displayName,
            actions: [action('fixture', 'Manage fixture', {target: existing.id})]};
          choices.set(l.entityId, l);
          return {title: l.name, detail, actions: [
            action('add', 'Add fixture', {target: l.entityId, confirm: `Add ${l.entityId} to ${selected.name}? Automation stays off for this fixture until you assign zones and enable management.`,
              fields: [field('name', 'Display name', {initial: l.name})]})]};
        });
        // Keep the signed selections in the service, out of both renderer payloads.
        this.#fixturePicker = {snapshot, choices};
        return {title: 'Choose Home Assistant lights', rows, description: choices.size ? 'Select one fixture to add.'
          : rows.length ? 'All reported fixtures are already added.' : 'No selectable fixtures were reported.'};
      }
      case 'fixture': {
        const snapshot = await this.#runtime(id);
        const l = snapshot.lights.find(item => item.id === target);
        if (!l) throw new Error('Fixture no longer available.');
        if (snapshot.home.role === 'viewer') return view(l.displayName, lightDetail(l));
        const paused = this.#pauses.has(id);
        const mode = (key: string, label: string) => action(key, label, {target,
          ...(!this.services.studioStream && key !== 'auto' && {fields: [returnField(l)]}),
          confirm: `${label} for ${l.displayName}? The reported state changes only after device feedback.` +
            (this.services.studioStream ? '' : `\n${l.entityId} · Currently ${l.overrideMode.replaceAll('_', ' ')}` +
              (key === 'auto' ? '\nResume Auto releases the override.' : '\nBy default this stays in place until you resume Auto.') +
              (l.managed ? '' : '\nUnmanaged. The controller will not operate this fixture.'))});
        const controls = paused ? [] : [mode('on', 'Force on'), mode('off', 'Force off'), mode('auto', 'Resume auto')];
        if (!paused) controls.push(action('wallSwitch', 'Wall-switch behavior', {target, fields: [returnField(l, true)],
          confirm: `Apply to future wall-switch changes on ${l.displayName} (${l.entityId}). This leaves any current override in place.`,
          submit: 'Save behavior'}));
        if (snapshot.home.role === 'owner') controls.push(action('classify', 'Classify fixture', {target, fields: [
          choice('kind', 'Location', ['indoor', 'outdoor_property'], l.classification),
          choice('blind', 'Allow inferred outdoor occupancy', ['No', 'Yes'], l.inferredOccupancyEligible ? 'Yes' : 'No')]}));
        if (snapshot.zones.length || l.managed || l.zoneIds.length) {
          const assigned = new Set(l.zoneIds);
          // Saving other edits must not unlink a zone just because its reading is missing.
          const labels = new Map(snapshot.zones.map(zone => [zone.id, zone.name]));
          const reported = labels.size;
          for (const id of assigned) if (!labels.has(id)) labels.set(id, 'No reading');
          const warning = labels.size === reported ? '' :
            ' Some assigned zones have no reading. Check the published model before removing them.';
          controls.push(action('assign', 'Assign zones', {target,
            confirm: `In Auto, ${l.displayName} (${target}) responds when any selected zone has eligible activity.${warning}`, fields: [
            ...Array.from(labels, ([id, name]) => field('zone/' + id, name + ' · ' + id,
              {kind: 'toggle', initial: assigned.has(id) ? 'Yes' : 'No'})),
            choice('managed', 'Enable management', ['No', 'Yes'], l.managed ? 'Yes' : 'No')]}));
        }
        const problem = retirementIssue(snapshot, l);
        if (snapshot.home.role === 'owner' && !paused && !problem) {
          const token = randomUUID();
          this.#retirement = {token, snapshot, light: l};
          controls.push(action('retireLight', 'Retire selection', {target: token,
            confirm: `Retire ${l.displayName} (${l.entityId}) from ${snapshot.home.name} (${id})? Home Assistant and the physical light stay unchanged. You can select it again later.`}));
        }
        return view(l.displayName, lightDetail(l) + (paused
          ? '\nLocal Shadow is awaiting sync. Check the controller receipt before changing overrides.'
          : snapshot.home.role === 'owner' && problem ? '\n' + problem : ''), controls);
      }
      case 'retireLight': {
        const proposal = this.#retirement;
        const stale = 'Reopen the fixture and review the current light and controller before retiring this selection.';
        if (!owner || !proposal || proposal.token !== target || proposal.snapshot !== this.lastSnapshot ||
            proposal.snapshot.homeId !== id || proposal.snapshot.configRevision !== revision ||
            !proposal.snapshot.edge.id || this.#pauses.has(id)) throw new Error(stale);
        const {snapshot, light} = proposal;
        const matches = (state: RuntimeSnapshot | undefined) => {
          const current = state?.lights.find(item => item.id === light.id && item.homeId === id);
          return state?.homeId === id && state.home.role === 'owner' && state.configRevision === revision &&
            state.worldRevision === snapshot.worldRevision && state.edge.id === snapshot.edge.id &&
            current?.entityId === light.entityId && current.displayName === light.displayName && !retirementIssue(state, current);
        };
        const current = await client.homeStatus(id);
        if (this.#retirement !== proposal || this.#pauses.has(id) || !matches(current) ||
            (this.services.studioStream && !matches(this.services.studioStream()))) throw new Error(stale);
        const receipt = await client.retireLight(light.id, id, {expectedConfigRevision: revision,
          expectedWorldRevision: snapshot.worldRevision, expectedEdgeId: proposal.snapshot.edge.id,
          expectedEntityId: light.entityId});
        this.#retirement = undefined;
        return view('Selection retired', `${light.displayName} (${light.entityId}) removed from ${snapshot.home.name}. Home Assistant is unchanged. Check Controller for sync.` +
          (receipt.cleanupWarning ? '\n' + receipt.cleanupWarning : ''), [action('lights', 'Review lights'), action('edge', 'Controller')]);
      }
      case 'add': {
        const review = this.#fixturePicker;
        const candidate = review?.choices.get(target);
        const edgeId = review?.snapshot.edge.id;
        const stale = 'Reopen Choose Home Assistant lights and review the fixture again.';
        if (!owner || !review || !candidate || !edgeId || review.snapshot !== this.lastSnapshot ||
            review.snapshot.configRevision !== revision) throw new Error(stale);
        const displayName = required(input, 'name');
        const current = await client.homeStatus(id);
        if (this.#fixturePicker !== review || current.home.role !== 'owner' || current.edge.id !== edgeId ||
            current.configRevision !== revision || current.lights.some(light => light.entityId === target)) throw new Error(stale);
        const added = await client.addLight({entityId: target, displayName}, id, {candidate, edgeId, configRevision: revision})
          .catch((error: unknown) => {
            if (error instanceof ControlPlaneError && error.code === 'invalid_candidate_attestation') {
              throw new Error('The controller could not verify this selection. ' + stale);
            }
            throw error;
          });
        this.#fixturePicker = undefined;
        return view('Fixture added', added.displayName + '\n' + lightDetail(added),
          [action('fixture', 'Manage fixture', {target: added.id}), action('candidates', 'Choose another light'), action('lights', 'Back to lights')]);
      }
      case 'resumeAll': {
        const latest = this.services.studioStream?.();
        const overrides = latest && reviewedOverrides(latest.lights.filter(light => light.homeId === id));
        let review: unknown;
        try { review = JSON.parse(input.reviewedOverrides ?? 'null'); } catch { review = null; }
        if (!latest || latest.homeId !== id || latest.home.id !== id || this.#pauses.has(id) ||
            latest.edge.state !== 'online' || !latest.edge.id || latest.edge.id !== input.reviewedEdgeId ||
            (!owner && selected.role !== 'manager') || latest.home.role !== selected.role ||
            selected.role !== input.reviewedRole || revision !== latest.configRevision ||
            !overrides?.length || !sameOverrides(review, overrides)) {
          throw new Error('Light overrides changed. Review this property again.');
        }
        await client.resumeAll(id, revision, latest.edge.id, overrides);
        return view('Resume all accepted', 'Check the reported state of each fixture.', back);
      }
      case 'on': case 'off': case 'auto': case 'wallSwitch': case 'classify': case 'assign': {
        let reviewedMode: LightRuntimeState['overrideMode'] | undefined;
        let overrideId: string | null = null;
        if (key === 'on' || key === 'off' || key === 'auto' || key === 'wallSwitch') {
          if (!owner && selected.role !== 'manager') throw new Error('Manager or Owner access is required.');
          if (this.#pauses.has(id)) throw new Error('Local Shadow is awaiting sync. Refresh the property before changing overrides.');
          // The native form retains its snapshot. Studio can receive a new override between redraws.
          const latest = this.services.studioStream ? this.services.studioStream() : this.lastSnapshot;
          const fixture = latest?.lights.find(light => light.homeId === id && light.id === target);
          if (latest?.homeId !== id || latest.home.id !== id || latest.home.role !== selected.role ||
              latest.configRevision !== revision || !fixture?.overrideMode ||
              (this.services.studioStream && (latest.home.role !== input.reviewedRole ||
                String(latest.configRevision) !== input.reviewedRevision || !fixture.entityId ||
                fixture.entityId !== input.reviewedEntityId || fixture.overrideMode !== input.reviewedMode ||
                fixture.overrideId !== input.reviewedOverrideId ||
                typeof fixture.managed !== 'boolean' || String(fixture.managed) !== input.reviewedManaged))) {
            throw new Error('Fixture controls changed. Close this dialog and review the light again.');
          }
          reviewedMode = fixture.overrideMode;
          overrideId = fixture.overrideId ?? null;
        }
        let l: LightRuntimeState;
        if (key === 'auto') l = await client.resumeAuto(target, id, revision, reviewedMode, overrideId);
        else if (key === 'wallSwitch') l = await client.setWallSwitchReturn(target, returnPolicy(input.returnToAuto), id, revision);
        else if (key === 'assign') {
          const zones = Object.entries(input).filter(([k, v]) => k.startsWith('zone/') && v === 'Yes').map(([k]) => k.slice(5));
          if (!zones.length && input.managed === 'Yes') throw new Error('Select at least one authored zone to enable automation.');
          l = await client.assignLight(target, zones, input.managed === 'Yes', id, revision);
        } else if (key === 'classify') {
          if (input.kind !== 'indoor' && input.kind !== 'outdoor_property') throw new Error('Choose a location.');
          if (input.blind === 'Yes' && input.kind !== 'outdoor_property') throw new Error('Inferred outdoor occupancy requires an outdoor fixture.');
          l = await client.classifyLight(target, input.kind, input.blind === 'Yes', id, revision);
        } else l = await client.setLight(target, key === 'on' ? 'forced_on' : 'forced_off', id, revision, reviewedMode,
          {overrideId, returnToAuto: returnPolicy(input.returnToAuto ?? 'manual')});
        return view(l.displayName, lightDetail(l), [action('lights', 'Back to lights')]);
      }
      case 'cameras': {
        const {cameras, home, eventSequence} = await this.#runtime(id);
        const owner = home.role === 'owner';
        const manage = home.role !== 'viewer';
        return {title: 'Cameras', capturedSequence: eventSequence, description: !owner && manage ? 'An Owner can connect new local sources. You can review existing calibrations here.' : cameras.length ? '' : 'No cameras are configured.',
          actions: owner ? [action('discover', 'Discover cameras'), action('connect', 'Bind authored camera', {fields: [
            field('camera', 'Authored camera ID'), field('name', 'Display name', {optional: true}), secret('source', 'ONVIF or RTSP address'),
            field('user', 'Username', {optional: true}), field('password', 'Camera password', {kind: 'secret', optional: true}),
            choice('profile', 'Profile', ['Automatic', 'T', 'S', 'manual']), field('profileToken', 'Profile token', {optional: true, kind: 'secret'})]})] : [],
          rows: cameras.map(c => ({id: c.id, title: c.name, detail: cameraDetail(c),
            actions: manage ? [action('calibrate', 'Calibrate', {target: c.id, fields: [field('points', '640 px image X, Y, world X, Z, optional height Y in metres (one row per marker)', {kind: 'multiline'}), field('floor', 'Floor height (m)'), field('forward', 'Camera forward (X, Y, Z)'), choice('policy', 'Visibility', ['reachable', 'in_view'])]}),
              ...(owner ? [action(c.cloudInferenceEnabled ? 'cloud-off' : 'cloud-on', c.cloudInferenceEnabled ? 'Disable cloud inference' : 'Allow cloud inference', {
                target: c.id, confirm: `${c.cloudInferenceEnabled ? 'Disable' : 'Allow'} encrypted cloud inference for ${c.name} (${c.id})?`})] : []),
              action('remove', 'Remove binding', {target: c.id, confirm: `Remove the camera binding for ${c.name} (${c.id})?`})] : []}))};
      }
      case 'discover': {
        const result = await client.discoverCameras(id);
        return {title: 'Camera discovery', description: result.discoveryState, rows: result.cameras.map(c => ({title: c.name, detail: `${c.hostHint} · ${c.profiles.join(', ')}`}))};
      }
      case 'connect': {
        const profile = input.profile;
        if (profile !== 'Automatic' && profile !== 'T' && profile !== 'S' && profile !== 'manual') throw new Error('Choose a camera profile.');
        const result = await client.connectCamera(required(input, 'camera'), {sourceAddress: required(input, 'source'),
          ...(input.user ? {username: input.user} : {}), ...(input.name ? {displayName: input.name} : {}), ...(input.password ? {password: input.password} : {}),
          ...(input.profileToken ? {profileToken: input.profileToken} : {}), ...(profile !== 'Automatic' ? {profile} : {})}, id, revision);
        return view(result.camera.name, result.edgeState, [action('cameras', 'Back to cameras')]);
      }
      case 'calibrate': {
        const {problem, correspondences, floorY, forwardWorld} = reviewCalibration(
          required(input, 'points'), required(input, 'floor'), required(input, 'forward'));
        if (problem) throw new Error(problem);
        const camera = await client.calibrateCamera(target, {correspondences, floorY, forwardWorld,
          imageSpace: 'rtmo_640', sightPolicy: input.policy === 'in_view' ? 'in_view' : 'reachable'}, id, revision);
        return view(camera.name, `Calibration ${camera.calibrationStatus ?? 'unconfirmed'}`, [action('cameras', 'Check calibration')]);
      }
      case 'remove': await client.removeCamera(target, id, revision); return view('Cameras', 'Binding removed.', back);
      case 'cloud-on': case 'cloud-off': {
        const c = await client.setCameraCloudInference(target, key === 'cloud-on', id, revision);
        return view(c.name, `Cloud inference ${c.cloudInferenceEnabled ? 'enabled' : 'disabled'}`, back);
      }
      case 'occupancy': {
        const {home, occupancy: sections, worldRevision, eventSequence, occupancyCorrections} = await this.#runtime(id);
        const latest = new Map(occupancyCorrections?.filter(item => item.worldRevision === worldRevision)
          .map(item => [item.sectionId, correctionDescription(item)]));
        const canCorrect = home.role === 'owner' || home.role === 'manager';
        const rows = sections.map(s => {
          const problem = occupancyCorrectionProblem(s.coverage, s.inferredOccupancyEnabled);
          const result = latest.get(s.sectionId);
          const detail = `${s.count} ${s.count === 1 ? 'person' : 'people'} · ${s.confidence} · ${s.kind}` +
            `\n${s.uncertainCount ?? 'Unknown'} uncertain · ${s.coverage ?? 'unknown'} coverage` +
            (s.coverageUncertain ? ' · Coverage uncertain' : '') + (canCorrect && problem ? '\n' + problem : '') +
            (result ? '\n' + result : '');
          const review = {target: s.sectionId, countReview: {worldRevision, count: s.count}};
          const name = `${s.name} (${s.sectionId})`;
          const actions = canCorrect && s.homeId === id && !problem ? [
            action('clear', 'Clear count', {...review,
              confirm: `Change the count from ${s.count} to zero for ${name}? This can affect automatic lighting.`}),
            action('reconcile', 'Correct count', {...review,
              confirm: `${name} · Current count ${s.count}. This can affect automatic lighting.`,
              fields: [field('count', 'People in this section (0–10000)', {initial: String(s.count)})],
              submit: 'Queue correction'}),
          ] : [];
          return {id: s.sectionId, title: s.name, detail, actions};
        });
        return {title: 'Occupancy', capturedSequence: eventSequence, description: sections.length ? '' : 'No sections reported.', rows};
      }
      case 'clear': case 'reconcile': {
        const count = key === 'clear' ? 0 : parseOccupancyCount(input.count ?? '');
        if (count === undefined) throw new Error('Enter a whole number from 0 to 10000.');
        let review: CountReview | undefined;
        let label = target;
        if (key === 'reconcile' || this.services.studioStream || input.reviewedWorldRevision !== undefined || input.reviewedCount !== undefined) {
          // Keep the reviewed inventory intact on failure. Retrying the same dialog
          // must not silently adopt a count returned by this independent read.
          const reviewed = this.lastSnapshot;
          const section = reviewed?.occupancy.find(s => s.homeId === id && s.sectionId === target);
          const stale = 'Refresh Occupancy and review the current section and count again.';
          if (!reviewed || !section || (!owner && selected.role !== 'manager') || String(reviewed.configRevision) !== input.reviewedRevision ||
              !Number.isSafeInteger(reviewed.worldRevision) || reviewed.worldRevision < 0 ||
              !Number.isSafeInteger(section.count) || section.count < 0 ||
              occupancyCorrectionProblem(section.coverage, section.inferredOccupancyEnabled) ||
              String(reviewed.worldRevision) !== input.reviewedWorldRevision || String(section.count) !== input.reviewedCount) {
            throw new Error(stale);
          }
          const matches = (snapshot: RuntimeSnapshot | undefined) => snapshot?.homeId === id &&
            snapshot.worldRevision === reviewed.worldRevision && snapshot.configRevision === revision &&
            snapshot.edge.id === reviewed.edge.id && snapshot.home.role === reviewed.home.role &&
            snapshot.occupancy.some(s => s.homeId === id && s.sectionId === target && s.count === section.count &&
              s.name === section.name && !occupancyCorrectionProblem(s.coverage, s.inferredOccupancyEnabled));
          const current = await client.homeStatus(id);
          if (this.lastSnapshot !== reviewed || !matches(current) ||
              (this.services.studioStream && !matches(this.services.studioStream()))) throw new Error(stale);
          review = {worldRevision: reviewed.worldRevision, count: section.count, edgeId: reviewed.edge.id};
          label = `${section.name} (${target})`;
        }
        const receipt = review ? await client.reconcileOccupancy(target, count, id, review)
          : await client.clearOccupancy(target, id);
        const reference = receipt.correctionId ? '' : ' · ' + receipt.requestId;
        const queued = `Queued for the controller${reference}\nRequested ${receipt.requestedCount} for ${label}. The count changes when the controller reports it.`;
        const result = view('Occupancy correction', receipt.cleanupWarning ? queued + '\n' + receipt.cleanupWarning : queued,
          [action('occupancy', 'Refresh occupancy')]);
        if (receipt.correctionId) {
          result.capturedSequence = this.lastSnapshot?.eventSequence ?? selected.eventSequence;
          result.correction = {correctionId: receipt.correctionId, sectionId: target, requestedCount: count, label,
            ...(receipt.cleanupWarning && {cleanupWarning: receipt.cleanupWarning})};
        }
        return result;
      }
      default: throw new Error('Unknown desktop action.');
    }
  }

  #reviewAction(target: LocalPauseTarget): Action {
    const id = randomUUID();
    this.#offline.set(id, target);
    return action('reviewLocalPause', 'Review local pause', {target: id});
  }

  async #reviewPause(id: string): Promise<Page> {
    const target = this.#offline.get(id);
    if (!target || this.#home || !this.#signedIn) throw new Error('Reopen Properties to review the local controller.');
    const {mode, revision, confirmed} = await this.#client.reviewLocalPause(target);
    if (this.#offline.get(id) !== target) throw new Error('Reopen Properties to review the local controller.');
    this.#offline.clear();
    const where = target.name + ' (' + target.homeId + ') · Controller ' + target.edgeId;
    if (mode === 'shadow') {
      if (confirmed) this.recordLocalPause(target.homeId, target.edgeId, revision, target.eventSequence);
      return {title: 'Local controller', localOnly: true, actions: [homesNav],
        description: where + '\n' + (confirmed ? 'Local pause confirmed. ' : '') +
          'Shadow · Configuration ' + revision + '. Check Properties when connected to verify sync.'};
    }
    const review = {id: randomUUID(), target, revision, deadline: performance.now() + 120_000};
    this.#review = review;
    return {title: 'Review local pause', localOnly: true,
      description: where + '\n' + mode + ' · Configuration ' + revision + ' · Active lease\n' +
        'Access was last verified online as Owner. Changes to your access cannot be checked offline.',
      actions: [action('confirmLocalPause', 'Pause locally', {target: review.id, submit: 'Pause locally',
        confirm: where + '\nPause automation at configuration ' + revision + '? Shadow mode stops automatic commands. ' +
          'Lights may stay on. Reconnect to resume automation.'}), homesNav]};
  }

  async #confirmPause(id: string): Promise<Page> {
    const review = this.#review;
    this.#review = undefined;
    if (!review || this.#home || !this.#signedIn || id !== review.id) throw new Error('Review the local controller again.');
    const {target, revision} = review;
    const uncertain = (message: string): Page => ({
      title: 'Pause not confirmed', localOnly: true,
      description: target.name + ' (' + target.homeId + ') · Controller ' + target.edgeId + '\n' + message,
      actions: [this.#reviewAction(target), homesNav],
    });
    if (performance.now() >= review.deadline) return uncertain('This review expired. Check the current configuration again.');
    try {
      const result = await this.#client.localPause(target.homeId, revision, target.edgeId, target);
      if (typeof result !== 'number') return uncertain('The configuration changed. Review the controller before trying again.');
      this.recordLocalPause(target.homeId, target.edgeId, result, target.eventSequence);
      return {title: 'Local pause', localOnly: true, actions: [homesNav],
        description: target.name + ' (' + target.homeId + ') · Controller ' + target.edgeId +
          '\nLocal pause confirmed. Shadow · Configuration ' + result +
          '. Lights may stay on. Check Properties when connected to verify sync.'};
    } catch (error) {
      if (isAccessLoss(error) || error instanceof UnreadableSessionError) throw error;
      if (error instanceof ControlPlaneError && ['local_access_changed', 'local_edge_binding_required'].includes(error.code)) {
        return {title: 'Pause not confirmed', localOnly: true, actions: [homesNav, accountNav],
          description: 'Local access changed. Reopen Properties to verify your access and the current controller mode.'};
      }
      return uncertain('The current controller response could not be verified. Check its mode before trying again.');
    }
  }

  async #account(direct = false): Promise<Page> {
    const change = action('server', 'Change server', {fields: [field('endpoint', 'Control-plane address', {initial: this.#client.endpoint})]});
    this.#signedIn = await this.#client.authenticated();
    if (!this.#signedIn) {
      this.#pauses.clear();
      this.#home = undefined;
      const hint = direct ? 'Browser approval uses a different address. Sign in here using your email, password and authenticator or recovery code.'
        : localCoordinators.includes(this.#client.endpoint) ? privateStackSignIn : '';
      return view(direct ? 'Sign in on this computer' : 'Account', [this.#client.endpoint, hint].filter(Boolean).join('\n'),
        [action('login', 'Sign in', {fields: [email, password, code]}),
        ...(direct ? [] : [action('device', 'Use browser')]),
        action('register', 'Create owner account', {fields: [email, password, field('household', 'Household name')]}),
        action('verify', 'Finish authenticator enrollment', {fields: [email, password, secret('code', 'Authenticator code')]}),
        action('restartEnrollment', 'Restart authenticator enrollment', {fields: [email, password],
          confirm: 'Lost the setup key before verification? Replace it and all recovery codes with your original password. Your old setup details will stop working. If already verified, sign in.'}),
        change]);
    }
    return view('Account', this.#client.endpoint, [homesNav, action('identity', 'Account details'), action('logout', 'Sign out')]);
  }

  async #properties(restore = false): Promise<Page> {
    const homes = await this.#client.listHomes();
    const recent = await this.#client.lastOpenedHome();
    this.#signedIn = true;
    this.#home = undefined;
    this.#snapshot = undefined;
    let description = homes.length ? 'Select a property.' : 'No properties yet.';
    let offline: Action | undefined;
    if (restore && recent && homes.some(home => home.id === recent)) {
      try {
        this.#home = await this.#client.selectHome(recent);
        return await this.#overview();
      } catch (error) {
        this.#home = undefined;
        this.#snapshot = undefined;
        if (isAccessLoss(error)) throw error;
        const [candidate] = await this.#client.offlinePauseTargets(error, recent);
        if (candidate) offline = this.#reviewAction(candidate);
        description = 'Could not reopen the last property. Select a property to try again.' +
          (offline ? ' The coordinator is unavailable. You can check the bound controller for a local pause.' : '');
      }
    }
    return {title: 'Properties', description,
      actions: [action('create', 'Create property', {fields: [field('name', 'Property name'),
        field('household', 'Household ID (blank uses the first household you own)', {optional: true})]}),
        action('identity', 'Choose household')],
      rows: homes.toSorted((a, b) => Number(b.id === recent) - Number(a.id === recent)).map(h => {
        // The property list has no writer ID. Reconcile a pause against
        // applied state only once we have the matching property runtime.
        const pause = h.role === 'owner' ? this.#pauses.get(h.id)?.revision ?? null : this.pendingLocalPause(h);
        const mode = pause === null ? modeDescription(h) : `Local Shadow · Configuration ${pause} · Awaiting sync`;
        const connection = h.edgeOnline === undefined ? '' : h.edgeOnline ? ' · Controller online' : ' · Controller not online';
        return {title: h.name, detail: `${h.id === recent ? 'Last opened · ' : ''}${h.role} · ${mode}${connection}\n${h.id}`,
          actions: [action('select', 'Open property', {target: h.id}), ...(offline && h.id === recent ? [offline] : [])]};
      })};
  }

  async #runtime(id: string) {
    const generation = this.#streamGeneration;
    const received = await this.#client.homeStatus(id);
    if (this.#home?.id !== id || generation !== this.#streamGeneration) {
      throw new Error('The selected property changed. Reopen Properties.');
    }
    // A live event can overtake the HTTP response. The role comes from the
    // authorized read because incremental events only carry runtime data.
    const current = this.services.studioStream?.() ?? (this.#listening ? this.lastSnapshot : undefined);
    const snapshot = current?.homeId === id && current.eventSequence > received.eventSequence &&
        current.worldRevision >= received.worldRevision && current.configRevision >= received.configRevision
      ? {...current, home: {...current.home, role: received.home.role}}
      : received;
    this.#snapshot = snapshot;
    this.#home = snapshot.home;
    this.pendingLocalPause(snapshot.home, snapshot.edge.id);
    return snapshot;
  }

  async #overview(): Promise<Page> {
    const home = this.#home;
    if (!home) throw new Error('Select a property.');
    const snapshot = await this.#runtime(home.id);
    return view(snapshot.home.name, `${modeDescription(snapshot.home)} · Edge ${snapshot.edge.state}\n${snapshot.cameras.length} cameras · ${snapshot.lights.length} fixtures · ${snapshot.occupancy.length} sections\nWorld revision ${snapshot.worldRevision} · Configuration revision ${snapshot.configRevision}`,
      [action('model', 'Open property model'),
        ...(!this.services.studioStream && snapshot.home.role !== 'viewer' ? [action('readiness', 'Check readiness')] : []),
        ...(snapshot.home.role === 'owner' ? [action('shadow', 'Use shadow mode', {confirm: 'Use shadow mode for this property?'}),
          action('active', 'Activate automation', {
            confirm: `Enable physical lighting for ${snapshot.home.name} at world ${snapshot.worldRevision}, configuration ${snapshot.configRevision}? Review fixture assignments first.`,
            activationReview: {worldRevision: snapshot.worldRevision, edgeId: snapshot.edge.id ?? ''},
          })] : [])]);
  }
}

export type WorkspacePage = Awaited<ReturnType<DesktopWorkspace['request']>>;
