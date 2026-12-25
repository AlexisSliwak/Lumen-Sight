import {deletionBlocked, householdImpact} from '../shared/account.js';
import type {HomeSummary, LightRuntimeState, RuntimeSnapshot} from '../shared/contracts.js';
import type {HomeLiveConnectionState, HomeLiveSubscription} from './services/home-live-stream.js';
import type {DeviceAuthorization, HttpControlPlaneClient, ManagedHomeClient} from './services/control-plane.js';
import {UnreadableSessionError} from './services/session-store.js';

export type DesktopClient = ManagedHomeClient & Pick<HttpControlPlaneClient, 'registerOwner' | 'signInFromDesktop' |
  'lastOpenedHome' | 'phoneSessions' | 'revokePhone' | 'account' | 'exportAccount' | 'revokeSession' | 'deleteAccount' |
  'inviteOwner' | 'acceptInvitation' | 'resetUnreadableSession'>;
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
  submit?: string;
  fields?: Input[];
  target?: string;
  confirm?: string;
}
interface Reading {
  open?: Action;
  name: string;
  values: string[];
  issue: string;
}
export interface Row {
  id?: string;
  title: string;
  detail?: string;
  actions?: Action[];
  columns?: string[];
  readings?: Reading[];
}
export interface Page {
  title: string;
  description?: string;
  rows?: Row[];
  actions?: Action[];
  healthy?: boolean;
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
  restoreEndpoint?(): Promise<string>;
  saveAccount?(archive: string): Promise<string | undefined>;
  browse(url: string): void;
  guide(open: boolean): Promise<string>;
  saveSnapshot(archive: string): Promise<string>;
  saveDiagnostics(): Promise<string>;
  alerts(): {connectionNotifications: boolean; automationNotifications: boolean};
  stopGuide(): Promise<void>;
  diagnostics(): Promise<{description: string; healthy: boolean}>;
  settings(key: string, target: string, fields: Fields): Promise<Page>;
  openModel(home: string, endpoint: string): Promise<void>;
}

const field = (key: string, label: string, options: Omit<Input, 'key' | 'label'> = {}): Input => ({key, label, ...options});
const secret = (key: string, label: string): Input => field(key, label, {kind: 'secret'});
const choice = (key: string, label: string, choices: string[], initial = choices[0]): Input =>
  field(key, label, {kind: 'choice', choices, ...(initial ? {initial} : {})});
const action = (key: string, label: string, options: Omit<Action, 'key' | 'label'> = {}): Action => ({key, label, ...options});
const email = field('email', 'Email');
const password = secret('password', 'Password');
const code = secret('code', 'Authenticator or recovery code');
const view = (title: string, description: string, actions: Action[] = []): Page => ({title, description, actions});
const homeNav = [
  action('overview', 'Overview'), action('live', 'Live status'), action('edge', 'Property edge'), action('lights', 'Lights'),
  action('cameras', 'Cameras'), action('occupancy', 'Occupancy'),
];
const accountNav = action('account', 'Account');
const homesNav = action('homes', 'Properties');
const toolsNav = action('settings', 'Settings');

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

function vector(text: string, size: number): number[] {
  const pieces = text.trim().split(/[ ,\t]+/u);
  const values = pieces.map(Number);
  if (pieces.length !== size || !pieces.every(Boolean) || !values.every(Number.isFinite)) {
    throw new Error(`Enter ${size} finite coordinates per row.`);
  }
  return values;
}

const people = (count: number) => count === 1 ? '1 person' : count + ' people';
const readingTime = (timestamp: string | null) => timestamp ? new Date(timestamp).toLocaleString() : 'never';

function lightDetail(light: LightRuntimeState): string {
  return `Reported ${light.reportedState} · Desired ${light.desiredOn ? 'on' : 'off'} · ${light.connected ? 'connected' : 'disconnected'}\n${light.overrideMode.replaceAll('_', ' ')} · ${light.classification.replaceAll('_', ' ')} · ${light.managed ? 'managed' : 'unmanaged'}\nFixture: ${light.id} · ${light.entityId}\nReason: ${light.lastReason?.replaceAll('_', ' ') ?? 'none'}\nZones: ${light.zoneIds.join(', ') || 'unassigned'} · Last observed: ${readingTime(light.observedAt)}`;
}

export function liveGroups(snapshot: Pick<RuntimeSnapshot, 'cameras' | 'lights' | 'occupancy' | 'zones'>, onlyIssues: boolean) {
  let count = 0;
  function group(title: string, columns: string[], readings: Reading[], empty: string) {
    const flagged = readings.filter(r => r.issue);
    count += flagged.length;
    return {
      title: title + '  ·  ' + (onlyIssues ? flagged.length + ' of ' : '') + readings.length,
      columns,
      readings: onlyIssues ? flagged : [...flagged, ...readings.filter(r => !r.issue)],
      detail: readings.length ? '' : empty,
    };
  }
  const rows = [
    group('Cameras', ['Camera', 'Feed', 'Calibration'], snapshot.cameras.map(c => ({
      name: c.name, open: action('cameras', 'Review camera', {target: c.id}),
      values: [c.state.replaceAll('_', ' '), c.calibrated ? 'Ready' : 'Needed'],
      issue: c.state !== 'online' ? 'Check feed' : !c.calibrated ? 'Needs calibration' : '',
    })), 'Bind an authored camera in Cameras to see its feed.'),
    group('Occupancy', ['Section', 'People', 'Confidence'], snapshot.occupancy.map(s => ({
      name: s.name, open: action('occupancy', 'Review section', {target: s.sectionId}),
      values: [String(s.count), s.confidence],
      issue: s.confidence === 'uncertain' ? 'Check room' : '',
    })), 'Counts appear when the edge reports a section.'),
    group('Lights', ['Fixture', 'Reported', 'Desired', 'Mode', 'Check'], snapshot.lights.map(light => {
      const issue = !light.connected ? 'Disconnected'
        : ['unknown', 'unavailable'].includes(light.reportedState) ? 'No reading'
        : (light.reportedState === 'on') !== light.desiredOn ? 'Mismatch' : '';
      return {
        name: light.displayName, open: action('lights', 'Review fixture', {target: light.id}),
        values: [light.reportedState, light.desiredOn ? 'on' : 'off', light.overrideMode.replaceAll('_', ' '), issue || '—'],
        issue,
      };
    }), 'In Lights, choose the Home Assistant fixtures you want to monitor.'),
  ];
  if (!onlyIssues) rows.push(group('Zones', ['Zone', 'Transition', 'Reason'], snapshot.zones.map(z => ({
    name: z.name, values: [z.transition.replaceAll('_', ' '), z.reasons.join(', ').replaceAll('_', ' ') || '—'], issue: '',
  })), 'Author zones in the property model to see their lighting decisions.'));
  return {count, rows: onlyIssues ? rows.filter(r => r.readings.length) : rows};
}

export function modeDescription(home: HomeSummary): string {
  return `Mode ${home.lifecycle} · Configuration ${home.configRevision} · World ${home.worldRevision}`;
}

export class DesktopWorkspace {
  #client: DesktopClient;
  #home: HomeSummary | undefined;
  #signedIn = false;
  #restored = false;
  #snapshot: RuntimeSnapshot | undefined;
  #device: DeviceAuthorization | undefined;
  #subscription: HomeLiveSubscription | undefined;
  #connection: HomeLiveConnectionState = 'stopped';
  #alert = '';
  #lastUpdate = '';
  #listening = false;
  #onlyIssues = false;
  get selected() { return this.#home; }
  get lastSnapshot() {
    return this.#snapshot?.homeId === this.#home?.id ? this.#snapshot : undefined;
  }
  constructor(endpoint: string, private readonly services: Services) {
    this.#client = services.connect(desktopEndpoint(endpoint));
  }

  close() {
    this.#subscription?.stop();
    this.#subscription = undefined;
    this.#listening = false;
    this.#onlyIssues = false;
    this.#alert = '';
    this.#device = undefined;
  }

  livePage(): Page | undefined {
    const snapshot = this.lastSnapshot;
    if (!this.#listening || !snapshot) return;
    const connection = this.#connection === 'live' ? 'Live' : 'Last known · ' + this.#connection;
    const {count, rows} = liveGroups(snapshot, this.#onlyIssues);
    const actionLabel = snapshot.lifecycle === 'active' ? 'Physical commands enabled'
      : snapshot.lifecycle === 'degraded' ? 'Check the edge before operating' : 'Physical automation off';
    return {title: 'Live status', description: connection + ' · Received ' + this.#lastUpdate,
    telemetry: {
      current: this.#connection === 'live', edgeOnline: snapshot.edge.state === 'online',
      edge: 'Edge ' + snapshot.edge.state, mode: snapshot.lifecycle.toUpperCase(), automation: actionLabel,
      revisions: `World ${snapshot.worldRevision}   ·   Config ${snapshot.configRevision}   ·   Event ${snapshot.eventSequence}`,
      review: count ? count + ' to review' : 'No flagged readings', issues: count > 0, alert: this.#alert,
    },
    actions: [action('filterLive', this.#onlyIssues ? 'Show all' : 'Issues only'), action('live', 'Refresh'),
      action('exportSnapshot', 'Save status JSON',
      {confirm: 'Save a private copy of property, fixture and occupancy data on this computer?'})],
    rows};
  }

  // Render controls and remember the revision they describe from a single read.
  // A submit must still conflict if somebody edits the property after that read.
  async #review(id: string) {
    const snapshot = await this.#client.homeStatus(id);
    this.#snapshot = snapshot;
    this.#home = snapshot.home;
    return snapshot;
  }

  async #watch(id: string) {
    const snapshot = await this.#review(id);
    this.#subscription?.stop();
    this.#alert = '';
    this.#lastUpdate = new Date().toLocaleTimeString();
    this.#listening = true;
    this.#subscription = this.#client.streamHome(id, snapshot, {
      onState: state => { this.#connection = state; },
      onSnapshot: next => {
        if (this.#home?.id !== next.homeId || id !== next.homeId) return;
        const last = this.#snapshot;
        const alerts = this.services.alerts();
        if (last && alerts.connectionNotifications && last.edge.state !== next.edge.state) {
          this.#alert = 'Edge connection changed to ' + next.edge.state + '.';
        }
        if (last && alerts.automationNotifications && last.lifecycle !== next.lifecycle) {
          this.#alert = 'Automation changed to ' + next.lifecycle + '.';
        }
        this.#lastUpdate = new Date().toLocaleTimeString();
        this.#snapshot = next;
      },
    });
    return this.livePage()!;
  }

  async request(key: string, home: string, target: string, input: Fields) {
    if (home !== (this.#home?.id ?? '')) throw new Error('The selected property changed. Reopen Properties.');
    if (key === 'server' || key === 'homes' || key === 'select' || key === 'logout' || key === 'start') {
      this.#snapshot = undefined;
    }
    if (!this.#restored && (key === 'start' || key === 'account') && this.services.restoreEndpoint) {
      const previous = desktopEndpoint(await this.services.restoreEndpoint());
      if (previous !== this.#client.endpoint) this.#client = this.services.connect(previous);
      this.#restored = true;
    }
    const page = await this.#page(key, target, input);
    if (target && (key === 'cameras' || key === 'lights' || key === 'occupancy')) {
      // Refresh the scoped list before showing controls. A reading may disappear or change names.
      const match = page.rows?.find(row => row.id === target);
      page.rows = match ? [match] : [];
      page.description = match ? '' : 'This item is no longer available. Return to live status for current readings.';
      page.actions = [
        action('live', 'Back to live status', this.#onlyIssues ? {target: 'issues'} : {}),
        action(key, 'Show all'),
      ];
    }
    if (key !== 'live' && key !== 'filterLive' && key !== 'device') this.close();
    return this.#response(page);
  }

  failure(reason: Error | string) {
    const message = typeof reason === 'string' ? reason : reason.message;
    if (reason instanceof UnreadableSessionError) {
      // A normal inline error keeps the previous form and hides page actions.
      this.close();
      this.#snapshot = undefined;
      this.#home = undefined;
      this.#signedIn = false;
      return this.#response(view('Check local session', message, [accountNav,
        action('resetSession', 'Reset local session', {confirm:
          'Remove the unreadable login and local edge bindings on this computer? This cannot sign out the old session on the server.'})]));
    }
    return {...this.#response(view('Action needs attention', message, [accountNav,
      action('logout', 'Sign out', {confirm: 'Clear the protected desktop session on this device?'})])), failed: true};
  }

  #response(page: Page) {
    return {...page, role: this.#home?.role, revision: this.#home?.configRevision, signedIn: this.#signedIn, endpoint: this.#client.endpoint, home: this.#home?.id ?? '', homeName: this.#home?.name ?? '',
      navigation: [...(this.#signedIn ? [homesNav] : []), ...(this.#home ? homeNav : []), accountNav, toolsNav]};
  }

  async #page(key: string, target: string, input: Fields): Promise<Page> {
    const client = this.#client;
    switch (key) {
      case 'start':
        this.#signedIn = await client.authenticated();
        return this.#signedIn ? this.#properties() : this.#account();
      case 'account': return this.#account();
      case 'device': {
        if (await client.authenticated()) throw new Error('Sign out before switching accounts.');
        const authorization = await client.beginDeviceLogin();
        const url = new URL(authorization.verificationUri);
        if (url.origin !== new URL(client.endpoint).origin || url.username || url.password) {
          throw new Error('The sign-in link points to another server. Check your server address.');
        }
        this.#device = authorization;
        this.services.browse(url.href);
        return view('Approve this computer', 'Enter ' + authorization.userCode + ' at ' + url.href +
          '. Only approve a request you started. Return here when the browser confirms.', [
          action('deviceComplete', 'Finish sign-in'), accountNav]);
      }
      case 'deviceComplete': {
        if (!this.#device) throw new Error('Return to Account and request a fresh sign-in code.');
        await client.pollDeviceLogin(this.#device, Math.min(10, this.#device.expiresIn));
        this.#signedIn = true;
        return view('Signed in', client.endpoint, [homesNav]);
      }
      case 'identity': {
        const user = await client.account();
        return {title: user.email, description: 'Review your households, download a private copy of your activity or manage sign-ins.',
          actions: [action('sessions', 'Active sessions'), action('exportAccount', 'Export personal data', {
            target: user.review, confirm: 'Save your email, memberships, session dates and retained activity as a private JSON file? Store it somewhere safe.',
          }), action('acceptInvite', 'Accept invitation', {fields: [secret('invitation', 'One-time invitation')],
            confirm: 'Accept this household invitation, including Owner responsibilities if offered?'}),
          action('reviewDeletion', 'Review account deletion')],
          rows: user.households.map(h => ({title: h.name + ' · ' + h.role,
            detail: [h.id, ...h.properties.map(p => p.name)].join('\n'),
            actions: h.role === 'owner' ? [action('inviteOwner', 'Invite Owner', {target: h.id, fields: [email],
              confirm: 'Give another person full Owner control of ' + h.name + ' when they accept the invitation?'})] : []}))};
      }
      case 'sessions': {
        const user = await client.account();
        return {title: 'Active sessions', description: user.email + ' · Session types are reported by the client.',
          actions: [action('sessions', 'Refresh sessions'), action('identity', 'Account details')],
          rows: user.sessions.map(s => ({title: (s.current ? 'This device · ' : '') + s.client,
            detail: 'Signed in ' + new Date(s.createdAt).toLocaleString() + '\nExpires ' + new Date(s.expiresAt).toLocaleString(),
            actions: s.current ? [] : [action('revokeSession', 'Sign out device', {target: s.id,
              confirm: 'End this ' + s.client + ' session started ' + new Date(s.createdAt).toLocaleString() + '?'})]}))};
      }
      case 'revokeSession':
        await client.revokeSession(target);
        return view('Device signed out', 'The control plane revoked this session.', [action('sessions', 'Active sessions')]);
      case 'exportAccount': {
        if (!this.services.saveAccount) throw new Error('Open the desktop application to save an export.');
        const saved = await this.services.saveAccount(await client.exportAccount(target));
        return view(saved ? 'Personal data saved' : 'Export cancelled', saved ?? 'No file was written.', [action('identity', 'Account details')]);
      }
      case 'inviteOwner':
        return view('Private Owner invitation', (await client.inviteOwner(target, required(input, 'email'))) +
          '\nShare this one-time code privately. It expires in seven days. The recipient must accept it in Account details.',
          [action('identity', 'Account details')]);
      case 'acceptInvite':
        await client.acceptInvitation(required(input, 'invitation'));
        return view('Invitation accepted', 'Your household access has been updated.', [action('identity', 'Account details'), homesNav]);
      case 'reviewDeletion': {
        const user = await client.account();
        const removed = user.households.filter(h => h.outcome === 'remove');
        const names = removed.map(h => [h.name, ...h.properties.map(p => p.name)].join(' · '));
        const actions = [action('identity', 'Back to account')];
        if (!deletionBlocked(user)) actions.push(action('deleteAccount', 'Delete account permanently', {
          target: user.review, fields: [field('email', 'Type your account email'), password, code],
          confirm: ['Permanently delete ' + user.email + ' and sign out every session?',
            ...(names.length ? ['These households and properties will also be removed', ...names] : [])].join('\n'),
        }));
        return {title: 'Review account deletion', actions,
          description: 'All sessions and invitations end. Export your data first. Shared properties stay with their other Owners. Local files and edge data remain on their devices.',
          rows: user.households.map(h => ({title: h.name, detail: [householdImpact(h),
            ...h.properties.map(p => p.name + (p.paired ? ' · edge paired' : ''))].join('\n')}))};
      }
      case 'deleteAccount': {
        const {cleanupPending} = await client.deleteAccount(target, required(input, 'email'), required(input, 'password'), required(input, 'code'));
        this.#home = undefined;
        this.#snapshot = undefined;
        this.#signedIn = false;
        return view('Account deleted', cleanupPending
          ? 'All sessions ended. Unlock the credential store and reopen Account to remove local credentials.'
          : 'All control plane sessions have ended.', [accountNav]);
      }
      case 'server': {
        const endpoint = desktopEndpoint(required(input, 'endpoint'));
        this.#client = this.services.connect(endpoint);
        this.#restored = true;
        this.#home = undefined;
        this.#signedIn = false;
        return this.#account();
      }
      case 'register': {
        if (required(input, 'password').length < 12) throw new Error('Use at least 12 characters for the password.');
        const result = await client.registerOwner(required(input, 'email'), required(input, 'password'), required(input, 'household'));
        return view('Enroll your authenticator', `Authenticator setup key\n${result.totpSecret}\n\nSave your single-use recovery codes offline\n${result.recoveryCodes.join('\n')}`,
          [action('verify', 'Verify enrollment', {fields: [field('email', 'Email', {initial: required(input, 'email')}), password, secret('code', 'Authenticator code')]})]);
      }
      case 'login': case 'verify':
        await client.signInFromDesktop(required(input, 'email'), required(input, 'password'), required(input, 'code'), key === 'verify');
        this.#signedIn = true;
        return view('Signed in', client.endpoint, [homesNav]);
      case 'resetSession':
        await client.resetUnreadableSession();
        this.#home = undefined;
        this.#snapshot = undefined;
        this.#signedIn = false;
        return view('Local session reset', 'Sign in again and check Active sessions to revoke the old login.', [accountNav]);
      case 'logout':
        try { await client.logout(); }
        finally { this.#home = undefined; this.#signedIn = false; }
        return this.#account();
      case 'homes': return this.#properties();
      case 'create': {
        const householdId = input.household?.trim();
        const snapshot = await client.createHome({name: required(input, 'name'), ...(householdId ? {householdId} : {})});
        this.#snapshot = snapshot;
        this.#home = snapshot.home;
        return snapshot.home.role === 'owner'
          ? view(snapshot.home.name, 'Draft property created. Pair a local edge to start mapping.', [action('pair', 'Generate edge code')])
          : view(snapshot.home.name, 'Draft property created. An Owner needs to pair its edge before setup can continue.', [action('overview', 'View property')]);
      }
      case 'select':
        this.#home = await client.selectHome(target);
        return this.#overview();
      case 'settings': case 'preferences': case 'reset': case 'exportPreferences':
      case 'importPreferences': case 'check': case 'install': case 'openInstaller': case 'cancelUpdate': case 'bug': case 'idea': case 'releases': case 'whatsNew':
        return this.services.settings(key, target, input);
      case 'guide': case 'guide-local': return view('Operator guide', await this.services.guide(key === 'guide'), [action('guide', 'Reopen guide'), action('guide-stop', 'Stop guide')]);
      case 'guide-stop': await this.services.stopGuide(); return view('Operator guide', 'Guide stopped.', [toolsNav]);
      case 'doctor': return {title: 'Installation diagnostics', actions: [toolsNav, action('doctor', 'Check again'),
        action('saveDiagnostics', 'Save diagnostics JSON', {confirm: 'Save application version, platform and component readiness? This excludes paths, credentials and home data.'})],
        ...await this.services.diagnostics()};
      case 'saveDiagnostics': return view('Diagnostics saved', await this.services.saveDiagnostics(), [toolsNav]);
    }
    const selected = this.#home;
    if (!selected || !this.#signedIn) throw new Error('Sign in and select a property first.');
    const id = selected.id;
    const revision = input.reviewedRevision === undefined ? selected.configRevision : Number(input.reviewedRevision);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Reopen the property and review the latest changes.');
    const back = homeNav.filter(item => item.key === 'overview');
    switch (key) {
      case 'overview': return this.#overview();
      case 'live':
        if (target === 'issues') this.#onlyIssues = true;
        return this.#watch(id);
      case 'filterLive': {
        if (!this.#listening) throw new Error('Reopen Live status to review this property.');
        this.#onlyIssues = !this.#onlyIssues;
        return this.livePage()!;
      }
      case 'exportSnapshot': {
        const snapshot = this.lastSnapshot;
        if (!snapshot) throw new Error('Reopen Live status to refresh this property.');
        return view('Status saved', await this.services.saveSnapshot(JSON.stringify(snapshot, null, 2)), [action('live', 'Back to live status')]);
      }
      case 'model': await this.services.openModel(id, client.endpoint); return view(selected.name, 'Opening the property model in its own editor window.', back);
      case 'shadow': case 'active': {
        const home = await client.setHomeLifecycle(key, id, revision);
        this.#home = home;
        return view(home.name, modeDescription(home), back);
      }
      case 'edge': {
        const {edge, home} = await this.#review(id);
        return view('Property edge', `${edge.state} · Last seen: ${edge.lastSeenAt ?? 'never'}`, home.role === 'owner' ? [
          action('pair', 'Generate edge code', {confirm: 'Request a fresh one-time edge pairing code?' }),
          action('bind', 'Bind local edge', {fields: [field('url', 'Local HTTPS address'), secret('token', 'Local edge token')]}),
          action('ha', 'Connect Home Assistant', {fields: [field('url', 'Home Assistant URL'), secret('token', 'Access token')]}),
          action('phone', 'Pair a phone'), action('phones', 'Phone access'), action('release', 'Release edge', {confirm: 'Release the current edge before pairing a replacement?'})] : []);
      }
      case 'phones': case 'revokePhone': {
        if (selected.role !== 'owner') throw new Error('Only an Owner can review phone access.');
        if (key === 'revokePhone') await client.revokePhone(id, target);
        const sessions = await client.phoneSessions(id);
        return {title: 'Phone access', description: sessions.length ?
          'These devices can upload mapping passes to this property. Account sign-ins are managed separately.' :
          'No phones have been paired. Choose Pair a phone on the Property edge page.',
          actions: [action('edge', 'Back to property edge')], rows: sessions.map(s => ({
            title: s.active ? 'Active phone' : s.revokedAt ? 'Revoked' : 'Expired',
            detail: 'Device fingerprint · ' + s.deviceFingerprint + '\nCreated ' + s.createdAt + ' · Expires ' + s.expiresAt,
            actions: s.active ? [action('revokePhone', 'Revoke phone access', {target: s.sessionId,
              confirm: 'Stop this phone uploading new mapping frames? The phone must pair again. Saved layouts stay on the edge.'})] : [],
          }))};
      }
      case 'pair': case 'phone': {
        const p = key === 'pair' ? await client.pairEdge(id, revision) : await client.createMobilePairing(id);
        if ('home' in p) this.#home = p.home;
        const identity = 'edgeFingerprint' in p ? `\nLocal address: ${p.endpoint}\nFingerprint: ${p.edgeFingerprint}` : '';
        return view('One-time pairing code', `${p.pairingCode}\nExpires ${p.expiresAt}${identity}`, [action('edge', 'Done')]);
      }
      case 'bind': {
        const result = await client.connectLocalEdge(id, required(input, 'url'), required(input, 'token'));
        return view('Local edge bound', result.endpoint, back);
      }
      case 'ha': {
        const result = await client.configureHomeAssistant({baseUrl: required(input, 'url'), accessToken: required(input, 'token')}, id);
        return view('Home Assistant', result.state, back);
      }
      case 'release': this.#home = await client.releaseEdge(id, revision); return view('Property edge', 'Edge released.', back);
      case 'lights': {
        const {lights, home} = await this.#review(id);
        const manage = home.role !== 'viewer';
        return {title: 'Lights', description: lights.length ? '' : 'No fixtures selected.', actions: manage ? [action('candidates', 'Choose Home Assistant lights')] : [],
          rows: lights.map(l => ({id: l.id, title: l.displayName, detail: lightDetail(l), actions: manage ? [action('fixture', 'Manage fixture', {target: l.id})] : []}))};
      }
      case 'candidates': {
        const result = await client.lightCandidates(id);
        return {title: 'Choose Home Assistant lights', description: result.lights.length ? 'Select one fixture to add.' : 'No selectable fixtures were reported.',
          rows: result.lights.map(l => ({title: l.name, detail: `${l.entityId} · Reported ${l.reportedState}`, actions: [
            action('add', 'Add fixture', {target: l.entityId, fields: [field('name', 'Display name', {initial: l.name})]})]}))};
      }
      case 'fixture': {
        const snapshot = await this.#review(id);
        const l = snapshot.lights.find(item => item.id === target);
        if (!l) throw new Error('Fixture no longer available.');
        if (snapshot.home.role === 'viewer') return view(l.displayName, lightDetail(l));
        const controls = [action('on', 'Force on', {target}), action('off', 'Force off', {target}), action('auto', 'Resume auto', {target})];
        if (snapshot.home.role === 'owner') controls.push(action('classify', 'Classify fixture', {target, fields: [
          choice('kind', 'Location', ['indoor', 'outdoor_property'], l.classification),
          choice('blind', 'Allow inferred outdoor occupancy', ['No', 'Yes'], l.inferredOccupancyEligible ? 'Yes' : 'No')]}));
        if (snapshot.zones.length || l.managed || l.zoneIds.length) controls.push(action('assign', 'Assign zones', {target, fields: [
          ...snapshot.zones.map(zone => field('zone/' + zone.id, zone.name + ' · ' + zone.id, {kind: 'toggle', initial: l.zoneIds.includes(zone.id) ? 'Yes' : 'No'})),
          choice('managed', 'Enable management', ['No', 'Yes'], l.managed ? 'Yes' : 'No')]}));
        return view(l.displayName, lightDetail(l), controls);
      }
      case 'add': case 'on': case 'off': case 'auto': case 'classify': case 'assign': {
        let l: LightRuntimeState;
        if (key === 'add') l = await client.addLight({entityId: target, displayName: required(input, 'name')}, id);
        else if (key === 'auto') l = await client.resumeAuto(target, id, revision);
        else if (key === 'assign') {
          const zones = Object.entries(input).filter(([k, v]) => k.startsWith('zone/') && v === 'Yes').map(([k]) => k.slice(5));
          if (!zones.length && input.managed === 'Yes') throw new Error('Select at least one authored zone to enable automation.');
          l = await client.assignLight(target, zones, input.managed === 'Yes', id, revision);
        } else if (key === 'classify') {
          if (input.kind !== 'indoor' && input.kind !== 'outdoor_property') throw new Error('Choose a location.');
          if (input.blind === 'Yes' && input.kind !== 'outdoor_property') throw new Error('Inferred outdoor occupancy requires an outdoor fixture.');
          l = await client.classifyLight(target, input.kind, input.blind === 'Yes', id, revision);
        } else l = await client.setLight(target, key === 'on' ? 'forced_on' : 'forced_off', id, revision);
        return view(l.displayName, lightDetail(l), [action('lights', 'Back to lights')]);
      }
      case 'cameras': {
        const {cameras, home} = await this.#review(id);
        const manage = home.role !== 'viewer';
        const owner = home.role === 'owner';
        return {title: 'Cameras', description: cameras.length ? '' : 'No cameras are configured.',
          actions: manage ? [action('discover', 'Discover cameras'), action('connect', 'Bind authored camera', {fields: [
            field('camera', 'Authored camera ID'), field('name', 'Display name', {optional: true}), secret('source', 'ONVIF or RTSP address'),
            field('user', 'Username', {optional: true}), field('password', 'Camera password', {kind: 'secret', optional: true}),
            choice('profile', 'Profile', ['Automatic', 'T', 'S', 'manual']), field('profileToken', 'Profile token', {optional: true, kind: 'secret'})]})] : [],
          rows: cameras.map(c => ({id: c.id, title: c.name, detail: `${c.id} · ${c.sourceKind}/${c.profile} · ${c.inferenceFps} fps · Last frame: ${readingTime(c.lastFrameAt)}\n${c.state.replaceAll('_', ' ')} · ${c.calibrated ? 'calibrated' : 'uncalibrated'} · Error ${c.reprojectionError ?? 'unknown'}\nCloud permission ${c.cloudInferenceEnabled ? 'on' : 'off'}`,
            actions: manage ? [action('calibrate', 'Calibrate', {target: c.id, fields: [field('points', 'Image X, Y and world X, Z in metres (one row per marker)', {kind: 'multiline'}), field('floor', 'Floor height (m)'), field('forward', 'Camera forward (X, Y, Z)')]}),
              ...(owner ? [action(c.cloudInferenceEnabled ? 'cloud-off' : 'cloud-on', c.cloudInferenceEnabled ? 'Disable cloud inference' : 'Allow cloud inference', {target: c.id, confirm: 'Change encrypted cloud inference consent for this camera?'})] : []),
              action('remove', 'Remove binding', {target: c.id, confirm: 'Remove this camera binding?'})] : []}))};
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
        const points = required(input, 'points').trim().split(/\r?\n/u).map(line => {
          const [imageX = NaN, imageY = NaN, worldX = NaN, worldZ = NaN] = vector(line, 4);
          return {imageX, imageY, worldX, worldZ};
        });
        if (points.length < 4) throw new Error('Enter at least four measured correspondences.');
        const [x = NaN, y = NaN, z = NaN] = vector(required(input, 'forward'), 3);
        const [floorY = NaN] = vector(required(input, 'floor'), 1);
        const camera = await client.calibrateCamera(target, {correspondences: points, floorY, forwardWorld: [x, y, z]}, id, revision);
        return view(camera.name, camera.calibrated ? 'Calibration confirmed.' : 'Sent to the edge. Refresh Cameras to check calibration.', [action('cameras', 'Check calibration')]);
      }
      case 'remove': await client.removeCamera(target, id, revision); return view('Cameras', 'Binding removed.', back);
      case 'cloud-on': case 'cloud-off': {
        const c = await client.setCameraCloudInference(target, key === 'cloud-on', id, revision);
        return view(c.name, `Cloud inference ${c.cloudInferenceEnabled ? 'enabled' : 'disabled'}`, back);
      }
      case 'occupancy': {
        const {occupancy: sections, home} = await this.#review(id);
        const manage = home.role !== 'viewer';
        return {title: 'Occupancy', description: sections.length ? '' : 'No sections reported.', rows: sections.map(s => ({
          id: s.sectionId, title: s.name, detail: `${people(s.count)} · ${s.confidence} · ${s.kind.replaceAll('_', ' ')} · Updated ${readingTime(s.updatedAt)}`,
          actions: manage ? [action('clear', 'Clear count', {target: s.sectionId, confirm: 'Clear this section’s uncertain count after checking the room?'})] : []}))};
      }
      case 'clear': {
        const receipt = await client.clearOccupancy(target, id);
        return view('Occupancy correction', `${receipt.name} · ${people(receipt.count)} · ${receipt.confidence}`, [action('occupancy', 'Refresh occupancy')]);
      }
      default: throw new Error('Unknown desktop action.');
    }
  }

  async #account(): Promise<Page> {
    const change = action('server', 'Change server', {fields: [field('endpoint', 'Control-plane address', {initial: this.#client.endpoint})]});
    this.#signedIn = await this.#client.authenticated();
    if (!this.#signedIn) {
      this.#home = undefined;
      return view('Account', this.#client.endpoint, [action('login', 'Sign in', {fields: [email, password, code]}),
        action('device', 'Use browser'),
        action('register', 'Create owner account', {fields: [email, password, field('household', 'Household name')]}),
        action('verify', 'Finish authenticator enrollment', {fields: [email, password, secret('code', 'Authenticator code')]}), change]);
    }
    return view('Account', this.#client.endpoint, [homesNav, action('identity', 'Account details'), action('logout', 'Sign out')]);
  }

  async #properties(): Promise<Page> {
    const homes = await this.#client.listHomes();
    const recent = await this.#client.lastOpenedHome();
    this.#signedIn = true;
    this.#home = undefined;
    return {title: 'Properties', description: homes.length ? 'Select a property.' : 'No properties yet.',
      actions: [action('create', 'Create property', {fields: [field('name', 'Property name'), field('household', 'Household ID (optional)', {optional: true})]})],
      rows: homes.toSorted((a, b) => Number(b.id === recent) - Number(a.id === recent)).map(h => ({
        title: h.name,
        detail: `${h.id === recent ? 'Last opened · ' : ''}${h.role} · ${modeDescription(h)}\n${h.id}`,
        actions: [action('select', 'Open property', {target: h.id})],
      }))};
  }

  async #overview(): Promise<Page> {
    const home = this.#home;
    if (!home) throw new Error('Select a property.');
    const snapshot = await this.#review(home.id);
    return view(snapshot.home.name, `${modeDescription(snapshot.home)} · Edge ${snapshot.edge.state}\n${snapshot.cameras.length} cameras · ${snapshot.lights.length} fixtures · ${snapshot.occupancy.length} sections\nWorld revision ${snapshot.worldRevision} · Configuration revision ${snapshot.configRevision}`,
      [action('model', 'Open property model'), ...(snapshot.home.role === 'owner' ? [action('shadow', 'Use shadow mode', {confirm: 'Use shadow mode for this property?'}),
        action('active', 'Activate automation', {confirm: 'Enable physical lighting after reviewing the property and fixture assignments?'})] : [])]);
  }
}

export type WorkspacePage = Awaited<ReturnType<DesktopWorkspace['request']>>;
