import {deletionBlocked, householdImpact} from '../shared/account.js';
import type {HomeSummary, LightRuntimeState, RuntimeSnapshot} from '../shared/contracts.js';
import type {HttpControlPlaneClient, ManagedHomeClient} from './services/control-plane.js';

export type DesktopClient = ManagedHomeClient & Pick<HttpControlPlaneClient, 'registerOwner' | 'signInFromDesktop' |
  'account' | 'exportAccount' | 'revokeSession' | 'deleteAccount' | 'inviteOwner' | 'acceptInvitation'>;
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
  target?: string;
  confirm?: string;
}
interface Row {id?: string; title: string; detail?: string; actions?: Action[]}
export interface Page {title: string; description?: string; rows?: Row[]; actions?: Action[]; healthy?: boolean}
interface Services {
  connect(endpoint: string): DesktopClient;
  saveAccount?(archive: string): Promise<string | undefined>;
  guide(): Promise<string>;
  stopGuide(): Promise<void>;
  diagnostics(): Promise<{description: string; healthy: boolean}>;
  update(install: boolean): Promise<string>;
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
  action('overview', 'Overview'), action('edge', 'Property edge'), action('lights', 'Lights'),
  action('cameras', 'Cameras'), action('occupancy', 'Occupancy'),
];
const accountNav = action('account', 'Account');
const homesNav = action('homes', 'Properties');
const toolsNav = action('tools', 'Application');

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

function lightDetail(light: LightRuntimeState): string {
  return `Reported ${light.reportedState} · Desired ${light.desiredOn ? 'on' : 'off'} · ${light.connected ? 'connected' : 'disconnected'}\n${light.overrideMode} · ${light.classification} · ${light.managed ? 'managed' : 'unmanaged'}\nFixture: ${light.id} · ${light.entityId}\nReason: ${light.lastReason ?? 'none'}\nZones: ${light.zoneIds.join(', ') || 'unassigned'} · Last observed: ${light.observedAt ?? 'never'}`;
}

export function modeDescription(home: HomeSummary): string {
  const applied = home.appliedLifecycle ?? 'unconfirmed';
  const receipt = home.lifecycleStatus ?? 'unconfirmed';
  const reason = home.lifecycleError ? ` · ${home.lifecycleError.replaceAll('_', ' ')}` : '';
  return `Controller ${applied} · Requested ${home.lifecycle} (${receipt})${reason}`;
}

export class DesktopWorkspace {
  #client: DesktopClient;
  #home: HomeSummary | undefined;
  #signedIn = false;
  #snapshot: RuntimeSnapshot | undefined;
  readonly #pauses = new Map<string, {edgeId: string; revision: number}>();
  get selected() { return this.#home; }
  get lastSnapshot() {
    return this.#snapshot?.homeId === this.#home?.id ? this.#snapshot : undefined;
  }
  constructor(endpoint: string, private readonly services: Services) {
    this.#client = services.connect(desktopEndpoint(endpoint));
  }

  recordLocalPause(homeId: string, edgeId: string, revision: number): void {
    this.#pauses.set(homeId, {edgeId, revision});
  }

  // A queued cloud edit can reserve the same revision as an offline pause.
  // Only applied evidence from this controller can supersede its receipt.
  pendingLocalPause(home: HomeSummary, edgeId?: string | null): number | null {
    const pause = this.#pauses.get(home.id);
    if (!pause) return null;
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
    if (home !== (this.#home?.id ?? '')) throw new Error('The selected property changed. Reopen Properties.');
    if (key === 'server' || key === 'homes' || key === 'select' || key === 'logout' || key === 'start') {
      this.#snapshot = undefined;
    }
    const page = await this.#page(key, target, input);
    return this.#response(page);
  }

  failure(message: string) {
    return {...this.#response(view('Action needs attention', message, [accountNav, action('logout', 'Sign out and reset session', {confirm: 'Clear the protected desktop session on this device?'})])), failed: true};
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
        return view('Device signed out', 'The coordinator revoked this session.', [action('sessions', 'Active sessions')]);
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
          description: 'All sessions and invitations end. Export your data first. Shared properties stay with their other Owners. Local files and controller data remain on their devices.',
          rows: user.households.map(h => ({title: h.name, detail: [householdImpact(h),
            ...h.properties.map(p => p.name + (p.paired ? ' · controller paired' : ''))].join('\n')}))};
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
        this.#pauses.clear();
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
        this.#pauses.clear();
        this.#signedIn = true;
        return view('Signed in', client.endpoint, [homesNav]);
      case 'logout':
        try { await client.logout(); }
        finally { this.#pauses.clear(); this.#home = undefined; this.#signedIn = false; }
        return this.#account();
      case 'homes': return this.#properties();
      case 'create': {
        const householdId = input.household?.trim();
        const snapshot = await client.createHome({name: required(input, 'name'), ...(householdId ? {householdId} : {})});
        this.#snapshot = snapshot;
        this.#home = snapshot.home;
        return snapshot.home.role === 'owner'
          ? view(snapshot.home.name, 'Draft property created. Pair a local controller to start mapping.', [action('pair', 'Generate edge code')])
          : view(snapshot.home.name, 'Draft property created. An Owner needs to pair its controller before setup can continue.', [action('overview', 'View property')]);
      }
      case 'select':
        this.#home = await client.selectHome(target);
        return this.#overview();
      case 'tools': return view('Application', client.endpoint, [
        action('guide', 'Open operator guide'), action('guide-stop', 'Stop guide'), action('doctor', 'Installation diagnostics'),
        action('check', 'Check for updates'), action('install', 'Open update installer', {confirm: 'Stage the compatible package and open its installer?'})]);
      case 'guide': return view('Operator guide', await this.services.guide(), [action('guide', 'Reopen guide'), action('guide-stop', 'Stop guide')]);
      case 'guide-stop': await this.services.stopGuide(); return view('Operator guide', 'Guide stopped.', [toolsNav]);
      case 'doctor': return {title: 'Installation diagnostics', ...await this.services.diagnostics()};
      case 'check': case 'install': return view('Software update', await this.services.update(key === 'install'), [toolsNav]);
    }
    const selected = this.#home;
    if (!selected || !this.#signedIn) throw new Error('Sign in and select a property first.');
    const id = selected.id;
    const owner = selected.role === 'owner';
    const manage = selected.role !== 'viewer';
    const revision = input.reviewedRevision === undefined ? selected.configRevision : Number(input.reviewedRevision);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Reopen the property and review the latest changes.');
    const back = homeNav.filter(item => item.key === 'overview');
    switch (key) {
      case 'overview': return this.#overview();
      case 'model': await this.services.openModel(id, client.endpoint); return view(selected.name, 'Opening the property model in its own editor window.', back);
      case 'shadow': case 'active': {
        const home = await client.setHomeLifecycle(key, id, revision);
        this.#home = home;
        return view(home.name, modeDescription(home), back);
      }
      case 'edge': {
        const edge = await client.edgeStatus(id);
        return view('Property edge', `${edge.state} · Last seen: ${edge.lastSeenAt ?? 'never'}`, owner ? [
          action('pair', 'Generate edge code'),
          action('bind', 'Bind local edge', {fields: [field('url', 'Local HTTPS address'), secret('token', 'Local edge token')]}),
          action('ha', 'Connect Home Assistant', {fields: [field('url', 'Home Assistant URL'), secret('token', 'Access token')]}),
          action('phone', 'Pair a phone'), action('release', 'Release edge', {confirm: 'Release the current edge before pairing a replacement?'})] : []);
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
        const lights = await client.listLights(id);
        return {title: 'Lights', description: !owner && manage ? 'An Owner can select new fixtures from the local Home Assistant connection.' : lights.length ? '' : 'No fixtures selected.', actions: owner ? [action('candidates', 'Choose Home Assistant lights')] : [],
          rows: lights.map(l => ({title: l.displayName, detail: lightDetail(l), actions: manage ? [action('fixture', 'Manage fixture', {target: l.id})] : []}))};
      }
      case 'candidates': {
        const result = await client.lightCandidates(id);
        return {title: 'Choose Home Assistant lights', description: result.lights.length ? 'Select one fixture to add.' : 'No selectable fixtures were reported.',
          rows: result.lights.map(l => ({title: l.name, detail: `${l.entityId} · Reported ${l.reportedState}`, actions: [
            action('add', 'Add fixture', {target: l.entityId, fields: [field('name', 'Display name', {initial: l.name})]})]}))};
      }
      case 'fixture': {
        const snapshot = await client.homeStatus(id);
        this.#snapshot = snapshot;
        this.#home = snapshot.home;
        const l = snapshot.lights.find(item => item.id === target);
        if (!l) throw new Error('Fixture no longer available.');
        const controls = [action('on', 'Force on', {target}), action('off', 'Force off', {target}), action('auto', 'Resume auto', {target})];
        if (owner) controls.push(action('classify', 'Classify fixture', {target, fields: [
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
        const cameras = await client.listCameras(id);
        return {title: 'Cameras', description: !owner && manage ? 'An Owner can connect new local sources. You can review existing calibrations here.' : cameras.length ? '' : 'No cameras are configured.',
          actions: owner ? [action('discover', 'Discover cameras'), action('connect', 'Bind authored camera', {fields: [
            field('camera', 'Authored camera ID'), field('name', 'Display name', {optional: true}), secret('source', 'ONVIF or RTSP address'),
            field('user', 'Username', {optional: true}), field('password', 'Camera password', {kind: 'secret', optional: true}),
            choice('profile', 'Profile', ['Automatic', 'T', 'S', 'manual']), field('profileToken', 'Profile token', {optional: true, kind: 'secret'})]})] : [],
          rows: cameras.map(c => ({id: c.id, title: c.name, detail: `${c.id} · ${c.sourceKind}/${c.profile} · ${c.inferenceFps} fps · Last frame: ${c.lastFrameAt ?? 'never'}\n${c.state} · ${c.eyeCalibrated ? 'eye height calibrated' : c.calibrated ? 'floor only' : 'uncalibrated'} · ${c.calibrationStatus ?? 'no receipt'}${c.calibrationError ? ' · ' + c.calibrationError : ''}\nCloud permission ${c.cloudInferenceEnabled ? 'on' : 'off'} · Processing ${c.cloudInferenceActive == null ? 'unknown' : c.cloudInferenceActive ? 'in cloud' : 'local'}`,
            actions: manage ? [action('calibrate', 'Calibrate', {target: c.id, fields: [field('points', '640 px image X, Y, world X, Z, optional height Y in metres (one row per marker)', {kind: 'multiline'}), field('floor', 'Floor height (m)'), field('forward', 'Camera forward (X, Y, Z)'), choice('policy', 'Visibility', ['reachable', 'in_view'])]}),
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
          ...(input.profileToken ? {profileToken: input.profileToken} : {}), ...(profile !== 'Automatic' ? {profile} : {})}, id);
        return view(result.camera.name, result.edgeState, [action('cameras', 'Back to cameras')]);
      }
      case 'calibrate': {
        const points = required(input, 'points').trim().split(/\r?\n/u).map(line => {
          const columns = line.trim().split(/[ ,\t]+/u).length;
          const [imageX = NaN, imageY = NaN, worldX = NaN, worldZ = NaN, worldY] = vector(line, columns === 5 ? 5 : 4);
          return {imageX, imageY, worldX, worldZ, ...(worldY === undefined ? {} : {worldY})};
        });
        if (points.length < 4) throw new Error('Enter at least four measured correspondences.');
        const [x = NaN, y = NaN, z = NaN] = vector(required(input, 'forward'), 3);
        const [floorY = NaN] = vector(required(input, 'floor'), 1);
        const camera = await client.calibrateCamera(target, {correspondences: points, floorY, forwardWorld: [x, y, z],
          imageSpace: 'rtmo_640', sightPolicy: input.policy === 'in_view' ? 'in_view' : 'reachable'}, id, revision);
        return view(camera.name, `Calibration ${camera.calibrationStatus ?? 'unconfirmed'}`, [action('cameras', 'Check calibration')]);
      }
      case 'remove': await client.removeCamera(target, id, revision); return view('Cameras', 'Binding removed.', back);
      case 'cloud-on': case 'cloud-off': {
        const c = await client.setCameraCloudInference(target, key === 'cloud-on', id, revision);
        return view(c.name, `Cloud inference ${c.cloudInferenceEnabled ? 'enabled' : 'disabled'}`, back);
      }
      case 'occupancy': {
        const sections = await client.listOccupancy(id);
        return {title: 'Occupancy', description: sections.length ? '' : 'No sections reported.', rows: sections.map(s => ({
          id: s.sectionId, title: s.name, detail: `${s.count} people · ${s.confidence} · ${s.kind}` +
            `\n${s.uncertainCount ?? 'Unknown'} uncertain · ${s.coverage ?? 'unknown'} coverage` +
            (s.coverageUncertain ? ' · Coverage uncertain' : ''),
          actions: manage ? [action('clear', 'Clear count', {target: s.sectionId, confirm: 'Queue a correction to zero for this section?'})] : []}))};
      }
      case 'clear': {
        const receipt = await client.clearOccupancy(target, id);
        return view('Occupancy correction', `Queued for the edge · ${receipt.requestId}`, [action('occupancy', 'Refresh occupancy')]);
      }
      default: throw new Error('Unknown desktop action.');
    }
  }

  async #account(): Promise<Page> {
    const change = action('server', 'Change server', {fields: [field('endpoint', 'Control-plane address', {initial: this.#client.endpoint})]});
    this.#signedIn = await this.#client.authenticated();
    if (!this.#signedIn) {
      this.#pauses.clear();
      this.#home = undefined;
      return view('Account', this.#client.endpoint, [action('login', 'Sign in', {fields: [email, password, code]}),
        action('register', 'Create owner account', {fields: [email, password, field('household', 'Household name')]}),
        action('verify', 'Finish authenticator enrollment', {fields: [email, password, secret('code', 'Authenticator code')]}), change]);
    }
    return view('Account', this.#client.endpoint, [homesNav, action('identity', 'Account details'), action('logout', 'Sign out')]);
  }

  async #properties(): Promise<Page> {
    const homes = await this.#client.listHomes();
    this.#signedIn = true;
    this.#home = undefined;
    return {title: 'Properties', description: homes.length ? 'Select a property.' : 'No properties yet.',
      actions: [action('create', 'Create property', {fields: [field('name', 'Property name'), field('household', 'Household ID (optional)', {optional: true})]})],
      rows: homes.map(h => {
        const pause = this.pendingLocalPause(h);
        const mode = pause === null ? modeDescription(h) : `Local Shadow · Configuration ${pause} · Awaiting sync`;
        return {title: h.name, detail: `${h.role} · ${mode}`, actions: [action('select', 'Open property', {target: h.id})]};
      })};
  }

  async #overview(): Promise<Page> {
    const home = this.#home;
    if (!home) throw new Error('Select a property.');
    const snapshot = await this.#client.homeStatus(home.id);
    this.#snapshot = snapshot;
    this.#home = snapshot.home;
    return view(snapshot.home.name, `${modeDescription(snapshot.home)} · Edge ${snapshot.edge.state}\n${snapshot.cameras.length} cameras · ${snapshot.lights.length} fixtures · ${snapshot.occupancy.length} sections\nWorld revision ${snapshot.worldRevision} · Configuration revision ${snapshot.configRevision}`,
      [action('model', 'Open property model'), ...(snapshot.home.role === 'owner' ? [action('shadow', 'Use shadow mode', {confirm: 'Use shadow mode for this property?'}),
        action('active', 'Activate automation', {confirm: 'Enable physical lighting after reviewing the property and fixture assignments?'})] : [])]);
  }
}

export type WorkspacePage = Awaited<ReturnType<DesktopWorkspace['request']>>;
