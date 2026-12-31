import {ApiError, request, nativeRequest, type Requester, type RequestOptions} from './api';
import {PairingRejected, readEdgeAccess, rejectPairing} from './pairing';
import {decode, type Credentials, type EncodedChunk, type Platform} from './platform';
import {Spool, type PassSummary} from './spool';
import {
  checkCheckpoint, completionDetail, mappingStatus, readPreview, uploadProblem,
  type CapturePreview, type SurveyMarker,
} from './mapping-contract';
import {
  integer,
  object,
  Serial,
  string,
  type Json,
} from './validation';
const stoppedWithoutSave = 'Camera stopped. The last save failed. Free storage and retry upload. Encrypted frames are preserved.';
const unconfirmedStop = 'Capture shutdown failed. Close the app to release the camera.';
const lostTracking = 'Tracking was lost. Hold still and mark this position again.';
export type PassAction = 'apply' | 'discard' | 'finish' | 'retry';
type UploadTarget = 'all' | 'active' | {saved: string};
interface SurveyInput {
  revision: number;
  positions: readonly string[];
  paste?: string;
}

export class Mapping {
  capabilities: Json | null = null;
  active: string | null = null;
  private owner?: {
    home: string;
    id: string;
    generation: number;
    surveyInput?: SurveyInput;
    rgbOnly?: boolean;
    trackedFrames: number;
    firstPoseNs?: number;
    lastPoseNs?: number;
    retry?: {delayMs: number; afterMs: number};
  };
  private opened?: string;
  private ready = false;
  private reviewing = false;
  private pairing = false;
  pairingRejected = false;
  shutdownError = '';
  private requestedMarker?: SurveyMarker;
  private capabilityRequest = 0;
  private readonly survey: SurveyMarker[] = [];
  get surveyCount(): number { return this.survey.length; }
  tracked: boolean | null = null;
  metric: boolean | null = null;
  surveyWaiting = false;
  status: ReturnType<typeof mappingStatus> | null = null;
  statusDetail = '';
  readonly previews = new Map<string, CapturePreview>();
  readonly uploadProblems = new Map<string, string>();
  private readonly results = new Map<string, {detail: string; committed: boolean; evidence?: string}>();
  recentResults(home: string) {
    return this.selected === home ? [...this.results].reverse() : [];
  }
  dismissResult(home: string, id: string): void {
    if (this.selected !== home || !this.results.has(id)) return;
    if (this.results.get(id)?.detail === this.detail) this.detail = '';
    this.results.delete(id);
    this.notify();
  }
  detail = '';
  private selected: string | null = null;
  private generation = 0;
  private startFence = 0;
  private lifecycle = new Serial();
  private frames = new Serial();
  private queued = 0;
  private frameWork: Promise<unknown> = Promise.resolve();
  private uploading?: Promise<void>;
  uploadsPaused = false;
  private frameWaiting = false;
  private initializing?: Promise<void>;
  private initialized = false;
  private disposed = false;
  private unsubscribe?: () => void;
  private failed = false;
  private starting = false;
  private cancelling = false;
  constructor(
    private native: Platform,
    private credentials: Credentials,
    private notify: () => void,
    private fetcher: Requester = nativeRequest,
    readonly coordinator?: string,
    readonly spool = new Spool(native),
  ) {}
  loadSavedPasses(): Promise<void> {
    return this.spool.open();
  }
  get savedPasses(): PassSummary[] {
    return this.spool.summaries.filter(p => p.state !== 'active');
  }
  get uploadInProgress(): boolean {
    return !!this.uploading;
  }
  get canDiscardSavedPass(): boolean {
    return !this.disposed && !this.uploading && !this.initializing && this.canForgetPairing;
  }
  async discardSavedPass(pass: PassSummary, allowed: () => boolean = () => true): Promise<string> {
    const generation = this.generation;
    const current = () => generation === this.generation && !this.disposed && allowed();
    if (!this.canDiscardSavedPass || !current())
      throw new Error('Wait for mapping to finish and review the saved pass again.');
    this.reviewing = true;
    this.notify();
    try {
      return await this.lifecycle.run(async () => {
        if (!current() || this.active || !this.savedPasses.some(p =>
          p.capture_id === pass.capture_id && p.home_id === pass.home_id &&
          p.coordinator === pass.coordinator && p.created_at === pass.created_at && p.state === pass.state &&
          p.next_sequence === pass.next_sequence && p.pending_frames === pass.pending_frames))
          throw new Error('This saved pass changed. Review the current copy before deleting it.');
        const cleanup = await this.discardLocal(pass, current);
        if (this.opened === pass.capture_id) this.opened = undefined;
        this.previews.delete(pass.capture_id);
        const detail = 'Saved pass removed from this phone.' + cleanup;
        if (this.selected === pass.home_id && this.coordinator === pass.coordinator) this.detail = detail;
        return detail;
      });
    } finally {
      this.reviewing = false;
      this.notify();
    }
  }
  passes(home: string): PassSummary[] {
    return this.spool.summaries.filter(pass =>
      pass.home_id === home && pass.coordinator === this.coordinator);
  }
  capturing(home: string): boolean {
    return this.ready && !this.cancelling && this.selected === home && this.owner?.home === home &&
      this.owner.generation === this.generation && this.owner.id === this.active;
  }
  get available(): boolean {
    return this.ready && !this.cancelling && !this.reviewing && !this.pairing;
  }
  get stoppingCamera(): boolean {
    return !this.ready && !!this.active && !this.shutdownError;
  }
  get canForgetPairing(): boolean {
    // A broken capture journal must not prevent retiring this phone.
    return !this.active && !this.cancelling && !this.reviewing && !this.pairing;
  }
  async checkCapabilities(home: string): Promise<void> {
    if (!this.available || this.selected !== home || this.pairingRejected) return;
    const generation = this.generation, requestId = ++this.capabilityRequest;
    const current = () => this.generation === generation && this.capabilityRequest === requestId;
    // The coordinator can lag the local world. Keep the survey base until the controller confirms a change.
    this.statusDetail = 'Checking local controller…';
    this.notify();
    try {
      const response = await this.captureRequest(home, '', {}, current);
      if (!current()) return;
      this.status = mappingStatus(response, home);
      if (this.owner?.surveyInput && this.owner.surveyInput.revision !== this.status.worldRevision)
        this.owner.surveyInput = undefined;
      this.statusDetail = '';
    } catch (error) {
      if (!current()) return;
      this.statusDetail = uploadProblem(error);
    }
    this.notify();
  }
  async replacePairing(
    home: string, replace: (current: () => boolean) => Promise<void>, action: 'pair' | 'forget' = 'pair',
  ): Promise<void> {
    const generation = this.generation;
    const current = () => generation === this.generation && this.selected === home &&
      !this.disposed && !this.active;
    if (!current() || !this.canForgetPairing || (action === 'pair' && !this.ready))
      throw new Error('Finish this pass before changing the pairing.');
    // A single frame may span several requests. Drain the old transport
    // before replacing credentials or opening any session at the new address.
    this.pairing = true;
    ++this.capabilityRequest;
    this.status = null;
    this.statusDetail = '';
    this.notify();
    try {
      await this.uploading;
      if (!current()) return;
      await replace(current);
      if (!current()) return;
      this.opened = undefined;
      this.pairingRejected = false;
      this.results.clear();
      this.previews.clear();
      this.uploadProblems.clear();
      this.detail = action === 'pair' ? 'Local edge paired securely.' :
        'Local pairing removed. Saved passes remain on this phone.' + (this.ready ? '' : ' Mapping recovery is unavailable.');
    } finally {
      this.pairing = false;
      if (this.pairingRejected) this.statusDetail = new PairingRejected().message;
      this.notify();
    }
  }
  // Drafts belong to this pass, even while a different tab is mounted.
  get surveyInput() {
    return this.owner?.id === this.active ? this.owner.surveyInput : undefined;
  }
  editSurvey(id: string | null, input: SurveyInput): void {
    const owner = this.owner;
    if (!owner || owner.id !== id || !this.capturing(owner.home) || this.surveyWaiting ||
        (this.status && input.revision !== this.status.worldRevision)) return;
    owner.surveyInput = input;
    this.notify();
  }
  get rgbOnly(): boolean {
    // The active provider may have fallen back since the last hardware probe.
    if (this.owner?.id === this.active && this.owner.rgbOnly !== undefined) return this.owner.rgbOnly;
    return this.capabilities?.camera_available === true && this.capabilities.pose_tracking_available === false &&
      this.capabilities.depth_mode !== 'checking';
  }
  get trackedFrames() { return this.owner?.trackedFrames ?? 0; }
  get poseSeconds() {
    const {firstPoseNs, lastPoseNs} = this.owner ?? {};
    return firstPoseNs === undefined || lastPoseNs === undefined ? 0 : (lastPoseNs - firstPoseNs) / 1e9;
  }
  // Only saved, tracked marks count. The controller still verifies the measured poses.
  surveyIssue(revision: number, position?: SurveyMarker['position_m']): string | undefined {
    const [a, b] = this.survey;
    if (!a) return;
    if (a.world_revision !== revision)
      return 'The world changed after position A. Start a new pass to survey this revision.';
    if (!position) return;
    const [x, , z] = a.position_m;
    const dx = position[0] - x, dz = position[2] - z;
    if (!b) {
      if (Math.hypot(dx, dz) < 1) return 'B must be at least 1 m from A horizontally. Check X and Z.';
      return;
    }
    const bx = b.position_m[0] - x, bz = b.position_m[2] - z;
    if (Math.abs(bx * dz - bz * dx) / Math.hypot(bx, bz) < 0.5)
      return 'C must be at least 0.5 m to the side of the line through A and B.';
  }
  mark(home: string, marker: SurveyMarker): void {
    if (!this.capturing(home) || this.surveyWaiting || this.surveyCount >= 3 ||
        this.tracked !== true || marker.position_m.some(value =>
          !Number.isFinite(value) || Math.abs(value) > 100_000))
      throw new Error('Wait for steady tracking and check all three coordinates.');
    const issue = this.surveyIssue(marker.world_revision, marker.position_m);
    if (issue) throw new Error(issue);
    this.requestedMarker = marker;
    this.surveyWaiting = true;
    this.notify();
  }
  initialize(): Promise<void> {
    if (this.disposed || this.initialized) return Promise.resolve();
    this.initializing ??= (async () => {
      this.capabilities = object(
        await this.native.invoke('capture.capabilities'),
      );
      if (this.disposed) return;
      await this.spool.open();
      if (this.disposed) return;
      this.unsubscribe = this.native.subscribe((v) => this.event(v));
      this.initialized = true;
    })().finally(() => {
      this.initializing = undefined;
    });
    return this.initializing;
  }
  async select(home: string | null): Promise<void> {
    if (this.disposed && home !== null) return;
    if (home !== this.selected) {
      this.detail = '';
      this.uploadsPaused = false;
      this.results.clear();
      this.survey.length = 0;
    }
    if (this.owner) this.owner.surveyInput = undefined;
    this.ready = false;
    this.pairingRejected = false;
    this.status = null;
    this.statusDetail = '';
    this.previews.clear();
    this.uploadProblems.clear();
    this.opened = undefined;
    this.selected = home;
    const generation = ++this.generation;
    if (this.shutdownError) {
      this.shutdownError = '';
      this.notify();
    }
    try {
      await this.finish(false);
    } catch (error) {
      if (generation === this.generation && this.active && !this.disposed) {
        this.shutdownError = unconfirmedStop;
        this.notify();
      }
      throw error;
    }
    await this.uploading;
    if (generation === this.generation && home) {
      await this.initialize();
      if (generation !== this.generation || this.disposed) return;
      this.ready = true;
      this.notify();
      void this.sync();
    }
  }
  async access(home: string): Promise<{origin: string; token: string}> {
    if (this.pairingRejected && this.selected === home) throw new PairingRejected();
    const generation = this.generation;
    try {
      return await readEdgeAccess(this.native, this.credentials, home, this.coordinator);
    } catch (error) {
      if (error instanceof PairingRejected && this.selected === home && generation === this.generation)
        this.blockPairing();
      throw error;
    }
  }
  private blockPairing(): void {
    if (this.pairingRejected) return;
    this.pairingRejected = true;
    ++this.capabilityRequest;
    ++this.startFence;
    this.opened = undefined;
    this.status = null;
    this.results.clear();
    this.previews.clear();
    this.uploadProblems.clear();
    this.statusDetail = new PairingRejected().message;
    this.detail = 'Encrypted passes remain on this phone.';
    if (this.active && !this.cancelling) this.fail('Capture stopped. ' + this.detail);
    else this.notify();
  }
  start(home: string): Promise<void> {
    const generation = this.generation,
      fence = this.startFence;
    return this.lifecycle.run(async () => {
      const check = () => {
        if (
          this.disposed || generation !== this.generation ||
          fence !== this.startFence ||
          !this.available || this.selected !== home
        )
          throw new Error('Selected property changed.');
      };
      check();
      await this.initialize();
      check();
      if (this.active) throw new Error('A capture is already active.');
      await this.access(home);
      check();
      if (this.capabilities?.camera_available !== true)
        throw new Error('No camera available. You can still review saved passes on this phone.');
      if (await this.native.invoke('capture.requestCameraPermission') !== true)
        throw new Error('Allow camera access in this phone’s settings, then start the mapping pass again.');
      check();
      const pass = await this.spool.start(home, this.coordinator);
      this.owner = {home, id: pass.capture_id, generation, trackedFrames: 0};
      this.requestedMarker = undefined;
      this.survey.length = 0;
      this.tracked = this.metric = null;
      this.surveyWaiting = false;
      this.active = pass.capture_id;
      this.failed = false;
      this.starting = true;
      // Camera initialization can wait for native tracking. Expose the
      // pass-specific cancel action before waiting for the first frame.
      this.notify();
      try {
        check();
        await this.native.invoke('capture.startPass', {
          home_id: home,
          capture_id: pass.capture_id,
          first_sequence: pass.next_sequence,
        });
        check();
        this.capabilities = object(
          await this.native.invoke('capture.capabilities'),
        );
        check();
        this.detail = 'Capturing real device frames';
      } catch (e) {
        await this.native.invoke('capture.stopPass');
        // A concurrent property switch must still preserve every startup frame.
        await this.saveStoppedPass(pass.capture_id);
        throw e;
      } finally {
        this.starting = false;
        this.notify();
      }
      void this.sync('active');
    });
  }
  private async saveStoppedPass(id: string): Promise<void> {
    // A final frame may already be in transit when native stop completes.
    let pending;
    do {
      pending = this.frameWork;
      await pending;
    } while (pending !== this.frameWork);
    this.active = null;
    if (this.owner) this.owner.surveyInput = undefined;
    this.shutdownError = '';
    try {
      await this.spool.finish(id, this.owner?.generation === this.generation ? 'finished' : 'interrupted');
    } catch {
      if (this.owner?.generation === this.generation) this.detail = stoppedWithoutSave;
      this.notify();
      throw new Error(stoppedWithoutSave);
    }
  }
  async finish(upload = true, expectedId?: string): Promise<void> {
    if (expectedId !== undefined && this.active !== expectedId) return;
    ++this.startFence;
    if (this.starting) await this.native.invoke('capture.stopPass');
    return this.lifecycle.run(async () => {
      const id = this.active;
      if (!id || (expectedId !== undefined && id !== expectedId)) return;
      await this.native.invoke('capture.stopPass');
      await this.saveStoppedPass(id);
      if (this.selected && this.owner?.generation === this.generation)
        this.detail = this.passes(this.selected).some(pass => pass.capture_id === id)
          ? 'Pass saved. Frames stay encrypted until accepted.'
          : 'No frames were captured. Start a new pass.';
      this.notify();
      if (upload) {
        await this.uploading;
        await this.sync();
      }
    });
  }
  private async discardLocal(pass: PassSummary, current: () => boolean): Promise<string> {
    try {
      await this.spool.removePass(pass, true, current);
      this.uploadProblems.delete(pass.capture_id);
      return '';
    } catch {
      if (!current()) return '';
      // The manifest commits before unreferenced ciphertext is removed.
      if (!this.spool.summaries.some(p => p.capture_id === pass.capture_id)) {
        this.uploadProblems.delete(pass.capture_id);
        return ' Reopen the app to finish clearing encrypted files.';
      }
      throw new Error('The pass was not deleted. Check storage and retry Discard saved pass.');
    }
  }
  async cancel(home = this.selected): Promise<void> {
    if (!home || !this.capturing(home) || this.cancelling) return;
    const owner = this.owner;
    if (!owner) return;
    const current = () => this.owner === owner && this.generation === owner.generation &&
      this.selected === home && !this.disposed;
    this.cancelling = true;
    ++this.startFence;
    this.detail = 'Cancelling mapping pass…';
    this.notify();
    try {
      if (this.starting) await this.native.invoke('capture.cancelPass');
      await this.lifecycle.run(async () => {
        if (!current()) return;
        await this.native.invoke('capture.cancelPass');
        await this.frameWork;
        await this.uploading;
        if (!current()) return;
        const pass = this.passes(home).find(p => p.capture_id === owner.id);
        if (!pass) {
          this.detail = 'Mapping pass cancelled.';
          return;
        }
        let confirmed = false;
        try {
          const receipt = await this.send(home, owner.id, 'cancel', {capture_id: owner.id}, current);
          confirmed = receipt.capture_id === owner.id && receipt.home_id === home && receipt.state === 'cancelled';
        } catch {
          // The user explicitly chose local deletion. The edge may be offline.
        }
        if (!current()) return;
        try {
          const cleanup = await this.discardLocal(pass, current);
          if (current()) this.detail = (confirmed ? 'Mapping pass cancelled.'
            : 'Local pass deleted. Edge cancellation could not be confirmed.') + cleanup;
        } catch (error) {
          if (current()) this.detail = 'Camera stopped. The pass was not deleted. Check storage and retry Discard saved pass.';
          throw error;
        } finally {
          if (current()) {
            this.opened = undefined;
            owner.surveyInput = undefined;
            this.active = null;
          }
        }
      });
    } catch (error) {
      if (current() && this.active) this.detail = 'Camera stop unconfirmed. Retry cancellation or close the app.';
      throw error;
    } finally {
      this.cancelling = false;
      this.notify();
    }
  }
  private event(raw: unknown): void {
    if (this.disposed) return;
    try {
      const event = object(raw);
      if (event.type !== 'frame') {
        if (!this.ready || (event.capture_id !== undefined && event.capture_id !== this.active))
          return;
        // Stop notifications can arrive after the journal outcome.
        if (event.state === 'stopped' || event.state === 'cancelled') return;
        if (event.state === 'degraded') this.tracked = false;
        if (event.state === 'failed' || event.state === 'error') {
          if (this.active && event.capture_id === this.active)
            this.fail(
              'Capture stopped because the camera became unavailable. Encrypted frames are preserved.',
            );
          return;
        }
        this.detail =
          typeof event.detail === 'string' ? event.detail : string(event.state);
        this.notify();
        return;
      }
      // Drain already accepted frames, but never accept another frame after
      // losing access, even if the native camera is slow to stop.
      if (
        !this.active ||
        this.owner?.generation !== this.generation ||
        event.capture_id !== this.active ||
        this.failed ||
        this.cancelling
      )
        return;
      if (this.queued >= 8)
        throw new Error('Storage cannot keep up; capture stopped.');
      // Snapshot the request on delivery. A queued older frame must never
      // become the observation for a marker tapped after that frame arrived.
      const marker = this.requestedMarker;
      this.requestedMarker = undefined;
      this.queued++;
      this.frameWork = this.frames
        .run(async () => {
          if (
            this.failed ||
            this.cancelling ||
            event.capture_id !== this.active
          )
            return;
          const rgb = decode(event.rgb_bytes),
            depth = event.depth_bytes
              ? decode(event.depth_bytes)
              : new Uint8Array();
          if (rgb.length + depth.length > 32 * 1024 * 1024)
            throw new Error('Capture frame exceeds the size limit.');
          const bytes = new Uint8Array(8 + rgb.length + depth.length);
          const view = new DataView(bytes.buffer);
          view.setUint32(0, rgb.length);
          view.setUint32(4, depth.length);
          bytes.set(rgb, 8);
          bytes.set(depth, 8 + rgb.length);
          const metadata = object(event.metadata);
          const tracked = typeof metadata.pose_confidence === 'number' &&
            metadata.pose_confidence >= 0.8 && metadata.pose_confidence <= 1 &&
            Array.isArray(metadata.pose_transform_column_major) &&
            metadata.pose_transform_column_major.length === 16 &&
            metadata.pose_transform_column_major.every(Number.isFinite);
          await this.spool.append(
            string(event.capture_id),
            string(event.frame_id),
            integer(event.sequence),
            bytes,
            {
              ...metadata,
              ...(marker && tracked ? {survey_anchor: marker} : {}),
              schema: 2,
              timestamp_ns: event.timestamp_ns,
              rgb_bytes: rgb.length,
              depth_bytes: depth.length,
              payload_format: 'lumen.capture-frame.v2',
            },
          );
          if (!this.ready) return;
          this.tracked = tracked;
          this.metric = metadata.metric_depth === true && depth.byteLength > 0;
          const owner = this.owner;
          if (owner && owner.id === event.capture_id) {
            if (metadata.source === 'android_camerax' || metadata.source === 'ios_avfoundation') owner.rgbOnly = true;
            else if (tracked || metadata.source === 'android_arcore' || metadata.source === 'ios_arkit') owner.rgbOnly = false;
            if (tracked) {
              owner.trackedFrames++;
              const time = event.timestamp_ns;
              if (typeof time === 'number' && Number.isFinite(time) && time >= 0) {
                owner.firstPoseNs = Math.min(owner.firstPoseNs ?? time, time);
                owner.lastPoseNs = Math.max(owner.lastPoseNs ?? time, time);
              }
            }
          }
          if (marker) {
            this.surveyWaiting = false;
            if (tracked) {
              this.survey.push(marker);
              if (this.detail === lostTracking) this.detail = '';
            } else this.detail = lostTracking;
          }
          this.notify();
          void this.sync('active');
        })
        .catch(() => this.fail())
        .finally(() => {
          this.queued--;
        });
    } catch {
      this.fail();
    }
  }
  private fail(
    detail = 'Capture stopped because frame storage failed. Encrypted frames are preserved.',
  ): void {
    if (this.failed) return;
    this.failed = true;
    const id = this.active,
      generation = this.generation;
    this.detail = detail;
    this.notify();
    if (!id) return;
    const shutdown = this.finish(false, id),
      fence = this.startFence;
    const current = () =>
      generation === this.generation && fence === this.startFence;
    void shutdown
      .then(() => {
        if (current() && this.failed && !this.active) {
          this.detail = detail;
          this.notify();
        }
      })
      .catch(() => {
        if (!current()) return;
        this.detail = this.active ? unconfirmedStop : stoppedWithoutSave;
        this.notify();
      });
  }
  async setUploadsPaused(home: string, paused: boolean): Promise<void> {
    if (this.disposed || home !== this.selected || !this.available || this.uploadsPaused === paused) return;
    const generation = this.generation;
    this.uploadsPaused = paused;
    this.notify();
    if (paused) return;
    await this.uploading;
    if (generation === this.generation) await this.sync();
  }
  sync(target: UploadTarget = 'all'): Promise<void> {
    if (this.disposed || !this.initialized || this.starting || !this.available || !this.selected ||
        this.pairingRejected || this.uploadsPaused)
      return Promise.resolve();
    const generation = this.generation;
    const activeOnly = target === 'active';
    if (this.uploading) {
      // A frame can finish being written just after the uploader saw an empty
      // queue. Coalesce those wakes, and never retry every old rejected pass
      // at the frame rate of a new capture.
      if (activeOnly) this.frameWaiting = true;
      return this.uploading;
    }
    this.frameWaiting = false;
    // Check only automatic wakes, after recording any wake that overlapped
    // an upload. Manual retry and finish always bypass the delay.
    const retry = this.owner?.retry;
    if (activeOnly && retry && performance.now() < retry.afterMs) return Promise.resolve();
    const capture = this.active;
    this.uploading = this.upload(target)
      .catch((error: unknown) => {
        if (generation !== this.generation || this.pairingRejected || this.uploadsPaused) return;
        this.opened = undefined;
        if (activeOnly && this.active !== capture) return;
        this.detail = `Upload paused. ${uploadProblem(error)} Encrypted frames are retained.`;
        this.notify();
      })
      .finally(() => {
        this.uploading = undefined;
        if (generation === this.generation && (!activeOnly || !this.active)) this.notify();
        if (generation === this.generation && this.frameWaiting && this.active)
          void this.sync('active');
      });
    if (!activeOnly && !this.active) this.notify();
    return this.uploading;
  }
  private async upload(target: UploadTarget): Promise<void> {
    const generation = this.generation,
      home = this.selected;
    const valid = () => generation === this.generation && this.available && !this.pairingRejected && !this.uploadsPaused;
    if (!home) return;
    let rejected = 0, reason = '';
    for (const pass of this.passes(home)) {
      if (!valid()) return;
      if (this.previews.has(pass.capture_id) ||
          (target === 'active' && pass.capture_id !== this.active) ||
          (typeof target === 'object' && (target.saved !== pass.capture_id || pass.state !== 'finished'))) continue;
      try {
        // Recover only this property's interrupted startup records. A drained
        // positive sequence still needs its completion receipt.
        if (pass.state !== 'active' && !pass.next_sequence) {
          await this.spool.removePass(pass, false, valid);
          if (valid()) this.notify();
          continue;
        }
        if (pass.state === 'interrupted') continue;
        await this.uploadPass(pass, valid);
        if (this.owner?.id === pass.capture_id) this.owner.retry = undefined;
      } catch (error) {
        const declined = error instanceof ApiError && [400, 404, 409, 410, 413, 415, 422].includes(error.status);
        let message = uploadProblem(error);
        if (declined && !error.code)
          message = `The controller declined this pass (HTTP ${error.status}). Check the recording and controller before retrying.`;
        // Backgrounding can finish a recording while its last frame ACK is in flight.
        const saved = valid() && this.active !== pass.capture_id
          ? this.passes(home).find(p => p.capture_id === pass.capture_id) : undefined;
        if (saved?.state === 'finished') {
          if (!saved.pending_frames && declined && (error.status === 404 || error.code === 'capture_gap' ||
              (error.status === 409 && !error.code)))
            message = 'The controller could not confirm the result. Check the world in Studio before discarding this copy.';
          this.uploadProblems.set(saved.capture_id, message);
        }
        if (valid() && this.active === pass.capture_id && this.owner?.id === pass.capture_id) {
          // Retry on the next frame once, then space out repeated failures.
          // The pass owns its delay, so replacement and cancellation need no timer.
          const prior = this.owner.retry;
          const delayMs = prior ? Math.min(10_000, Math.max(1_000, prior.delayMs * 2)) : 0;
          this.owner.retry = {delayMs, afterMs: performance.now() + delayMs};
        }
        // The edge can reject a single capture while accepting its siblings.
        // Transport, authorization, and receipt-integrity failures stop the batch.
        if (!declined) throw error;
        if (this.opened === pass.capture_id) this.opened = undefined;
        reason = message;
        rejected++;
      }
    }
    if (valid() && rejected && (target !== 'active' || this.active)) {
      const explanation = rejected === 1 ? reason : 'Check each saved pass for details.';
      this.detail = `The edge rejected ${rejected} capture ${rejected === 1 ? 'pass' : 'passes'}. ${explanation} Encrypted data is retained for retry.`;
      this.notify();
    }
  }
  private async uploadPass(p: PassSummary, valid: () => boolean): Promise<void> {
    const home = p.home_id;
    // A drained pass already has every frame ACK. Only the finish receipt
    // may be missing, even when the edge has since removed its payload.
    if (p.state === 'finished' && !p.pending_frames) return this.complete(p, valid);
    if (this.opened !== p.capture_id) {
      const checkpoint = await this.send(home, p.capture_id, 'start', {
        capture_id: p.capture_id,
        first_sequence: 0,
        acknowledged_frames: p.next_sequence - p.pending_frames,
      }, valid);
      if (!valid()) return;
      checkCheckpoint(checkpoint, p);
      this.opened = p.capture_id;
    }
    while (valid()) {
      const frame = this.spool.nextFrame(p.capture_id);
      if (!frame) break;
      for (const [index, descriptor] of frame.chunks.entries()) {
        if (!valid()) return;
        const chunk = await this.spool.readChunkEncoded(p, frame, index);
        if (!valid()) return;
        await this.send(
          home,
          p.capture_id,
          `frames/${encodeURIComponent(frame.frame_id)}/chunks/${index}`,
          undefined,
          valid,
          chunk,
          {
            'x-lumen-frame-sequence': String(frame.sequence),
            'x-lumen-chunk-sha256': descriptor.plain_sha256,
          },
        );
      }
      if (!valid()) return;
      const ack = await this.send(
        home,
        p.capture_id,
        `frames/${encodeURIComponent(frame.frame_id)}/complete`,
        {
          capture_id: p.capture_id,
          frame_id: frame.frame_id,
          sequence: frame.sequence,
          chunk_hashes: frame.chunks.map((c) => c.plain_sha256),
          metadata: frame.metadata,
        },
        valid,
      );
      await this.spool.acknowledge(p, frame, ack);
      if (this.owner?.id === p.capture_id) this.owner.retry = undefined;
      this.notify();
    }
    if (!valid()) return;
    const latest = this.passes(home).find(pass => pass.capture_id === p.capture_id);
    if (latest?.state === 'finished' && !latest.pending_frames) {
      await this.complete(latest, valid);
    }
  }
  private async complete(p: PassSummary, valid: () => boolean, digest?: string): Promise<void> {
    const generation = this.generation;
    const result = await this.send(p.home_id, p.capture_id, 'finish', {
      capture_id: p.capture_id,
      final_sequence: p.next_sequence,
      review: true,
      ...(digest ? {review_digest: digest} : {}),
    }, valid);
    if (result.home_id !== p.home_id || result.capture_id !== p.capture_id ||
        result.final_sequence !== p.next_sequence)
      throw new Error('Capture completion does not match the pass.');
    this.opened = undefined;
    if (result.state === 'review') {
      const preview = readPreview(p, result);
      if (!valid()) return;
      this.uploadProblems.delete(p.capture_id);
      this.previews.set(p.capture_id, preview);
      this.detail = digest ? 'The model changed. Inspect the updated preview.'
        : 'Preview ready. Review before applying the map.';
      this.notify();
      return;
    }
    if (result.state !== 'complete') throw new Error('The controller has not completed the pass.');
    const detail = completionDetail(result);
    await this.spool.removePass(p);
    this.uploadProblems.delete(p.capture_id);
    // Pausing uploads can leave a valid final receipt in flight. Keep it for this visit only.
    const pausedHere = this.uploadsPaused && this.available && !this.pairingRejected && !this.disposed &&
      generation === this.generation && this.selected === p.home_id;
    if (valid() || pausedHere) {
      const reconstruction = result.reconstruction === undefined ? undefined : object(result.reconstruction);
      const qualified = reconstruction?.qualified_frames;
      const evidence = typeof qualified === 'number' && Number.isSafeInteger(qualified) && qualified >= 0 &&
        qualified <= p.next_sequence
        ? `${qualified} of ${p.next_sequence} ${p.next_sequence === 1 ? 'frame' : 'frames'} qualified` : undefined;
      this.results.set(p.capture_id, {detail, committed: reconstruction?.decision === 'commit', evidence});
      if (this.results.size > 5) {
        // A burst of stale siblings must not hide the latest successful map.
        const rows = [...this.results];
        const keepFirst = rows[0]?.[1].committed && !rows.slice(1).some(([,row]) => row.committed);
        const oldest = rows[keepFirst ? 1 : 0];
        if (oldest) this.results.delete(oldest[0]);
      }
      this.previews.delete(p.capture_id);
      if (!this.active) this.detail = detail;
      if (reconstruction?.decision === 'commit') {
        const worldRevision = integer(reconstruction.world_revision);
        if (this.status && this.status.worldRevision < worldRevision) {
          this.status = {...this.status, worldRevision, registrationRequired: true};
        }
      }
      this.notify();
    }
  }
  async resolvePass(home: string, captureId: string, action: PassAction, digest?: string): Promise<void> {
    if (!this.available || this.selected !== home || this.active) return;
    if (action === 'retry') {
      if (this.uploadsPaused) throw new Error('Resume uploads before retrying this pass.');
      if (this.uploading || this.pairingRejected || this.previews.has(captureId) ||
          !this.passes(home).some(p => p.capture_id === captureId && p.state === 'finished' && p.next_sequence))
        throw new Error('Check this saved pass and its pairing before retrying.');
      return this.sync({saved: captureId});
    }
    const generation = this.generation;
    const valid = () => generation === this.generation && this.selected === home && !this.disposed;
    this.reviewing = true;
    try {
      await this.lifecycle.run(async () => {
        await this.uploading;
        if (!valid()) return;
        const pass = this.passes(home).find(p => p.capture_id === captureId);
        const preview = this.previews.get(captureId);
        if (!pass || pass.state === 'active' || preview?.digest !== digest)
          throw new Error('This mapping pass changed. Review it again.');
        if (action === 'finish') {
          if (this.uploadsPaused) throw new Error('Resume uploads before finishing this recording.');
          if (pass.state !== 'interrupted' || !pass.next_sequence || this.pairingRejected)
            throw new Error('Check this interrupted pass and local pairing before uploading.');
          await this.spool.finish(captureId);
          this.detail = 'Pass saved. Frames stay encrypted until accepted.';
          return;
        }
        if (action === 'apply') {
          if (!digest || pass.pending_frames) throw new Error('Review the full pass first.');
          try {
            await this.complete(pass, valid, digest);
          } catch (error) {
            if (!(error instanceof ApiError) || error.code !== 'revision_conflict' || !valid()) throw error;
            await this.complete(pass, valid);
            if (valid() && this.previews.has(captureId))
              this.detail = 'The property changed during approval. Review the refreshed candidate.';
          }
          return;
        }
        const suffix = preview ? 'discard' : 'cancel';
        let confirmed = false;
        try {
          const receipt = await this.send(home, captureId, suffix, {capture_id: captureId}, valid);
          confirmed = receipt.home_id === home && receipt.capture_id === captureId &&
            receipt.state === (preview ? 'discarded' : 'cancelled');
        } catch (error) {
          if (preview && (!(error instanceof ApiError) || error.status !== 404)) throw error;
        }
        if (!valid()) return;
        const cleanup = await this.discardLocal(pass, valid);
        if (valid()) {
          this.previews.delete(captureId);
          this.detail = (confirmed ? 'Pass discarded.' : 'Local pass deleted. Edge cleanup is unconfirmed.') + cleanup;
        }
      });
    } finally {
      this.reviewing = false;
      this.notify();
    }
    if (action === 'finish' && valid()) await this.sync();
  }
  private send(
    home: string,
    capture: string,
    suffix: string,
    body: Json | undefined,
    current: () => boolean,
    chunk?: EncodedChunk,
    headers: Record<string, string> = {},
  ): Promise<Json> {
    return this.captureRequest(home, `/${encodeURIComponent(capture)}/${suffix}`, {
      method: chunk ? 'PUT' : 'POST',
      headers: {'content-type': chunk ? 'application/octet-stream' : 'application/json', ...headers},
      body: chunk ?? JSON.stringify(body),
    }, current);
  }
  private async captureRequest(
    home: string, suffix: string, options: RequestOptions, current: () => boolean,
  ): Promise<Json> {
    const access = await this.access(home);
    if (!current() || this.pairingRejected) throw new Error('Mapping access changed.');
    try {
      return await request(`${access.origin}/api/v2/homes/${encodeURIComponent(home)}/captures${suffix}`, {
        ...options,
        headers: {
          ...options.headers,
          authorization: `Bearer ${access.token}`,
          'x-lumen-api-version': '2',
          'x-lumen-home-id': home,
        },
      }, this.fetcher);
    } catch (error) {
      if (!(error instanceof ApiError) ||
          !((error.status === 401 && error.code === 'unauthorized') ||
            (error.status === 403 && error.code === 'mobile_scope_denied'))) throw error;
      const generation = this.generation;
      // A newer status check can supersede the display, never a denial for
      // the same grant. Retire that grant even after leaving the property.
      if (current()) this.blockPairing();
      try {
        await rejectPairing(this.native, this.credentials, home, access.token, () => {
          if (!this.disposed && this.selected === home) this.blockPairing();
        }, this.coordinator);
      } catch {
        if (generation === this.generation && this.selected === home && this.pairingRejected) {
          this.statusDetail += ' Could not save this status. Forget this pairing before closing the app.';
          this.notify();
        }
      }
      throw new PairingRejected();
    }
  }
  background(): Promise<void> {
    return this.stopAndSave();
  }
  async stopAndSave(expectedId?: string): Promise<void> {
    const generation = this.generation;
    try {
      if (expectedId === undefined) await this.finish(false);
      else await this.finish(false, expectedId);
    } catch {
      if (generation !== this.generation) return;
      this.detail = this.active ? unconfirmedStop : stoppedWithoutSave;
      this.notify();
    }
  }
  async dispose(): Promise<void> {
    // Fence initialization before awaiting camera/upload shutdown: recovery may
    // still finish, but it must never acquire another native subscription.
    this.disposed = true;
    try {
      await this.select(null);
    } finally {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
    }
  }
}
