import type {Preferences} from '../../shared/preferences';
import type {UpdateInfo} from '../../shared/releases';
import type {WorkspacePage, Action, Input} from '../../dist/cli/desktop-workspace.js';
import type {FormRequest} from '../../dist/cli/desktop-service.js';
import type {ActivationReadiness, RuntimeSnapshot} from '../../dist/shared/contracts.js';
import type {HomeLiveConnectionState} from '../../dist/cli/services/home-live-stream.js';
import type {RoomPlan, SightReport} from '../../dist/cli/services/room-plan.js';

export type {WorkspacePage, Action, Input, FormRequest, ActivationReadiness, RuntimeSnapshot,
  HomeLiveConnectionState, RoomPlan, SightReport};
export type Provider = 'local' | 'railway';
export type Operation = 'start' | 'stop' | 'restart' | 'update';
export type MonitorRead<T> = T | {temporarilyUnavailable: string};
export type StudioReply<T> = {ok: true; value: T} | {ok: false; message: string};
export interface Component {
  id: string;
  name: string;
  status: string;
  health: string;
  revision: string;
  operations: Operation[];
}
export interface ServiceList {
  provider: Provider;
  name: string;
  components: Component[];
  connected: boolean;
  detail: string;
  identity: string;
}
export interface StudioSnapshot {
  snapshot: RuntimeSnapshot;
  localPause: number | null;
}
export interface StudioState {
  page: WorkspacePage;
  version: string;
  snapshot?: RuntimeSnapshot;
  localPause?: number | null;
  connection: HomeLiveConnectionState;
}
export type Feed =
  | {type: 'access-lost'; home: string; page: WorkspacePage}
  | ({type: 'snapshot'; home: string} & StudioSnapshot)
  | {type: 'state'; home: string; state: HomeLiveConnectionState};

export interface SettingsState {
  value: Preferences;
  warning: string;
  askForUpdates: boolean;
  automaticDownloads: boolean;
  ready: boolean;
  phase: 'idle' | 'checking' | 'verifying' | 'installing' | 'downloading' | 'restarting';
  outcome?: string;
  progress: number;
  checkedAt: number | null;
  info: UpdateInfo | null;
  status: string;
  failure: boolean;
  notification: string;
}
export type SettingsAction = 'read' | 'change' | 'reset' | 'export' | 'import' | 'check' | 'verify' | 'cancel' | 'dismiss'
  | 'allowDownloads' | 'stopDownloads' | 'download' | 'restart' | 'dismissOutcome' | 'later';
export type SupportLink = 'releases' | 'bug' | 'idea';

export interface Dashboard {
  settings(action: SettingsAction, value?: Partial<Preferences>): Promise<SettingsState>;
  watchSettings(listener: (state: SettingsState) => void): () => void;
  support(kind: SupportLink): Promise<void>;
  request(input: FormRequest): Promise<StudioState>;
  watch(listener: (event: Feed) => void): () => void;
  plan(home: string): Promise<MonitorRead<RoomPlan>>;
  sight(home: string): Promise<MonitorRead<SightReport>>;
  readiness(home: string, local: boolean): Promise<ActivationReadiness | null>;
  frame(home: string, camera: string): Promise<Uint8Array>;
  pause(home: string, revision: number, edgeId: string): Promise<StudioSnapshot | {retryRevision: number}>;
  restore(home: string, revision: number, digest: string): Promise<'queued' | 'complete'>;
  inspect(provider: Provider): Promise<ServiceList>;
  operate(provider: Provider, identity: string, component: string, revision: string, operation: Operation): Promise<ServiceList>;
  connectRailway(token: string): Promise<ServiceList>;
  forgetRailway(): Promise<void>;
  setupEdge(home: string, pairingCode: string, endpoint: string, expiresAtMs?: number): Promise<void>;
  rebind(home: string): Promise<void>;
  open(tool: 'study' | 'editor' | 'guide' | 'railway'): Promise<void>;
}
declare global {
  interface Window { readonly lumen: Dashboard }
}
