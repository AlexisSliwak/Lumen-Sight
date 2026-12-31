import type {EdgeCamera, PoseDetection, RawVideoFrame} from '../types.js';
import type {EdgeRuntime} from '../runtime.js';
import type {CameraCalibration, WorldPoseObservation} from './calibration.js';
import {poseToWorld} from './calibration.js';
import type {CloudInferenceClient} from './cloud-inference.js';
import type {PoseInference} from './inference.js';
import {cameraStreamUri} from './camera-source.js';
import {FfmpegDecoder, type DecoderOptions} from './rtsp.js';
import type {SecretStore} from './secret-store.js';
import {CameraAuthenticationError, CameraBindingError} from './camera-errors.js';
import type {CameraIssue} from '../generated/camera-health.js';

export interface CoreObservationFrame {
  readonly homeId: string;
  readonly monotonicMs: number;
  /** Omitted for a complete epoch. Partial epochs retain usable observations. */
  readonly coverage?: 'missing' | 'partial';
  readonly observations: readonly (WorldPoseObservation & {
    readonly cameraId: string;
  })[];
}

export interface CoreObservationSink {
  submit(frame: CoreObservationFrame, isCurrent?: () => boolean): Promise<void>;
}

export interface CalibrationProvider {
  calibration(homeId: string, cameraId: string): Promise<CameraCalibration | undefined>;
}

export interface CameraSupervisorOptions {
  readonly homeId?: string;
  readonly runtime: EdgeRuntime;
  readonly secrets: SecretStore;
  readonly inference: PoseInference;
  readonly calibrations: CalibrationProvider;
  readonly sink: CoreObservationSink;
  readonly cloudInference?: CloudInferenceClient;
  readonly ffmpegPath?: string;
  readonly epochMs?: number;
  readonly nowMonotonicMs?: () => number;
  readonly decoderFactory?: (
    cameraId: string,
    streamUri: string,
    options: DecoderOptions,
  ) => {frames(signal?: AbortSignal): AsyncIterable<RawVideoFrame>};
}

interface CameraRun {
  readonly camera: EdgeCamera;
  readonly signal: AbortSignal;
  revision: number;
  failedRevision: number;
  lastDecodedMs: number;
  lastHealthMs: number;
  failed?: boolean;
}

interface Contribution {
  readonly run: CameraRun;
  readonly revision: number;
  readonly cloud?: EdgeCamera;
  readonly unlocalized: boolean;
}

interface EpochEntry {
  readonly homeId: string;
  readonly monotonicMs: number;
  readonly cameraObservations: Map<string, Array<WorldPoseObservation & {readonly cameraId: string}>>;
  readonly runs: Map<string, Contribution>;
}

export class CameraSupervisor {
  readonly #options: CameraSupervisorOptions;
  readonly #controllers = new Map<string, AbortController>();
  readonly #runs = new Map<string, CameraRun>();
  // Inventory survives a decoder stop. Only reconciliation can retire a source.
  readonly #calibrated = new Map<string, Set<string>>();
  readonly #epochs = new Map<string, Map<number, EpochEntry & {deadline: NodeJS.Timeout}>>();
  readonly #epochMs: number;
  readonly #lastFlushedEpoch = new Map<string, number>();
  readonly #lastObservedMs = new Map<string, number>();
  #clockTimer: NodeJS.Timeout | undefined;
  #startedAtMs = 0;
  #reconcileTimer: NodeJS.Timeout | undefined;
  #generation = 0;
  readonly #submissions: EpochEntry[] = [];
  #submitting = false;

  constructor(options: CameraSupervisorOptions) {
    this.#options = options;
    this.#epochMs = options.epochMs ?? 200;
    if (!Number.isSafeInteger(this.#epochMs) || this.#epochMs < 1) {
      throw new Error('Camera fusion epoch must be a positive integer.');
    }
  }

  start(): void {
    if (this.#reconcileTimer) return;
    this.#startedAtMs = this.#now();
    this.#reconcile();
    this.#reconcileTimer = setInterval(() => this.#reconcile(), 5000);
    this.#clockTimer = setInterval(() => this.#advanceIdleHomes(), this.#epochMs);
  }

  startHome(homeId: string): void {
    for (const camera of this.#options.runtime.cameras(homeId)) {
      this.startCamera(camera);
    }
  }

  startCamera(camera: EdgeCamera): void {
    if (this.#options.homeId && camera.homeId !== this.#options.homeId) return;
    if (!camera.calibrated) return;
    const expected = this.#calibrated.get(camera.homeId) ?? new Set<string>();
    expected.add(camera.id);
    this.#calibrated.set(camera.homeId, expected);
    const key = `${camera.homeId}:${camera.id}`;
    if (this.#controllers.has(key)) {
      const run = this.#runs.get(key);
      if (run && this.#currentCamera(run) && sameSource(run.camera, camera)) return;
      this.stopCamera(camera.homeId, camera.id);
    }
    const controller = new AbortController();
    this.#controllers.set(key, controller);
    void this.#runCamera(camera, controller.signal).finally(() => {
      if (this.#controllers.get(key) === controller) this.#controllers.delete(key);
    });
  }

  stopCamera(homeId: string, cameraId: string): void {
    const key = `${homeId}:${cameraId}`;
    this.#controllers.get(key)?.abort();
    this.#controllers.delete(key);
    this.#runs.delete(key);
  }

  stop(): void {
    this.#generation += 1;
    for (const controller of this.#controllers.values()) controller.abort();
    this.#controllers.clear();
    this.#runs.clear();
    this.#calibrated.clear();
    for (const pending of this.#epochs.values()) {
      for (const entry of pending.values()) clearTimeout(entry.deadline);
    }
    this.#epochs.clear();
    this.#submissions.length = 0;
    this.#lastFlushedEpoch.clear();
    this.#lastObservedMs.clear();
    clearInterval(this.#reconcileTimer);
    clearInterval(this.#clockTimer);
    this.#reconcileTimer = undefined;
    this.#clockTimer = undefined;
  }

  async #runCamera(camera: EdgeCamera, signal: AbortSignal): Promise<void> {
    const run: CameraRun = {camera, signal, revision: 0, failedRevision: 0,
      lastDecodedMs: this.#now(), lastHealthMs: 0};
    this.#runs.set(`${camera.homeId}:${camera.id}`, run);
    // Identify the failing operation without sending exception text to the coordinator.
    let issue: CameraIssue = 'calibration_missing';
    try {
      if (!this.#currentCamera(run)) return;
      await this.#options.runtime.updateCameraState(camera.homeId, camera.id, 'connecting',
        {cloudFallbackActive: false});
      const calibration = await this.#options.calibrations.calibration(
        camera.homeId,
        camera.id,
      );
      if (!this.#currentCamera(run)) return;
      if (!calibration) throw new Error('Camera has no confirmed world calibration.');
      issue = 'stream_failed';
      const streamUri = await cameraStreamUri(camera, this.#options.secrets, signal);
      if (!this.#currentCamera(run)) return;
      const createDecoder = this.#options.decoderFactory ??
        ((id: string, uri: string, options: DecoderOptions) => new FfmpegDecoder(id, uri, options));
      const decoder = createDecoder(camera.id, streamUri, {
        ...(this.#options.ffmpegPath ? {ffmpegPath: this.#options.ffmpegPath} : {}),
        fps: camera.sampleFps,
        width: 640,
        height: 640,
        queueCapacity: 3,
      });
      for await (const frame of decoder.frames(signal)) {
        const currentCamera = this.#currentCamera(run);
        if (!currentCamera) return;
        if (this.#rejectLate(run, frame)) continue;
        run.lastDecodedMs = Number(frame.capturedAtMonotonicNs / 1_000_000n);
        this.#options.runtime.noteDecodedFrame(currentCamera,
          Date.now() - Math.max(0, this.#now() - run.lastDecodedMs));
        let cloud: EdgeCamera | undefined;
        let detections: readonly PoseDetection[];
        issue = 'inference_failed';
        try {
          detections = await this.#options.inference.infer(frame);
        } catch (localError) {
          const current = this.#currentCamera(run);
          if (!current) return;
          const inference = this.#options.cloudInference;
          if (!inference || !this.#options.runtime.fallbackCurrent(current)) throw localError;
          cloud = current;
          // Every fallback supersedes pending local work, even between health writes.
          run.failedRevision = ++run.revision;
          if (!current.cloudFallbackActive) {
            await this.#options.runtime.updateCameraState(camera.homeId, camera.id, 'degraded',
              {diagnostic: 'Local inference failed. Trying owner-approved cloud inference.',
                cloudFallbackActive: false, healthIssue: issue});
          }
          if (!this.#currentCamera(run)) return;
          issue = 'cloud_failed';
          try {
            detections = await this.#options.runtime.withCloudConsent(current, signal,
              active => inference.infer(camera.homeId, camera.id, frame, active));
          } catch (error) {
            if (!this.#currentCamera(run)) return;
            if (!this.#options.runtime.fallbackCurrent(current)) {
              issue = 'stream_failed';
              continue;
            }
            throw error;
          }
          // Only a matching worker response confirms that this camera used fallback.
          const source = this.#currentCamera(run);
          if (!source) return;
          if (!this.#options.runtime.fallbackCurrent(current)) continue;
          if (!source.cloudFallbackActive || this.#now() - run.lastHealthMs >= 10_000) {
            run.lastHealthMs = this.#now();
            await this.#options.runtime.updateCameraState(camera.homeId, camera.id, 'degraded',
              {diagnostic: 'Using owner-approved encrypted cloud inference fallback.',
                cloudFallbackActive: true, healthIssue: 'inference_failed'});
          }
        }
        if (!this.#currentCamera(run)) return;
        issue = 'calibration_missing';
        const latestCalibration = await this.#options.calibrations.calibration(camera.homeId, camera.id);
        const current = this.#currentCamera(run);
        if (!current) return;
        if (!latestCalibration) throw new Error('Camera has no confirmed world calibration.');
        issue = 'stream_failed';
        if (cloud && !this.#options.runtime.fallbackCurrent(cloud)) continue;
        this.#enqueue(current, frame, detections, latestCalibration, run, cloud);
      }
    } catch (error) {
      if (!this.#currentCamera(run)) return;
      run.failedRevision = ++run.revision;
      run.failed = true;
      const auth = error instanceof CameraAuthenticationError;
      if (error instanceof CameraBindingError) issue = 'source_unbound';
      await this.#options.runtime.updateCameraState(
        camera.homeId,
        camera.id,
        auth ? 'auth_error' : 'degraded',
        {diagnostic: error instanceof Error ? error.message : 'Camera processing failed.',
          cloudFallbackActive: false, healthIssue: auth ? 'authentication_failed' : issue},
      ).catch(() => undefined);
    }
  }

  #enqueue(
    camera: EdgeCamera,
    frame: RawVideoFrame,
    detections: readonly PoseDetection[],
    calibration: CameraCalibration,
    run: CameraRun,
    cloud: EdgeCamera | undefined,
  ): void {
    const monotonicMs = Number(frame.capturedAtMonotonicNs / 1_000_000n);
    const epoch = Math.floor(monotonicMs / this.#epochMs);
    if (this.#rejectLate(run, frame)) return;
    this.#lastObservedMs.set(camera.homeId,
      Math.max(this.#lastObservedMs.get(camera.homeId) ?? 0, monotonicMs));
    const observations: Array<WorldPoseObservation & {readonly cameraId: string}> = [];
    for (const [index, detection] of detections.entries()) {
      const observation = poseToWorld(
        camera.id,
        frame.sequence,
        index,
        detection,
        calibration,
      );
      if (observation) observations.push({...observation, cameraId: camera.id});
    }
    const homeId = camera.homeId;
    let pending = this.#epochs.get(homeId);
    if (!pending) {
      pending = new Map();
      this.#epochs.set(homeId, pending);
    }
    let entry = pending.get(epoch);
    if (!entry) {
      // A new batch gets its own window. Replacing a frame never extends it.
      entry = {
        homeId, monotonicMs: epoch * this.#epochMs,
        cameraObservations: new Map(), runs: new Map(),
        deadline: setTimeout(() => this.#flushThrough(homeId, epoch), this.#epochMs),
      };
      pending.set(epoch, entry);
    }
    // A frame is a complete observation, including an empty scene. Retain only
    // the latest frame per camera so a burst cannot create duplicate people.
    entry.runs.set(camera.id, {run, revision: ++run.revision, ...(cloud ? {cloud} : {}),
      unlocalized: detections.length > observations.length});
    entry.cameraObservations.set(camera.id, observations);
    if (pending.size > 1) this.#flushThrough(homeId, epoch - 1);
  }

  #flushThrough(homeId: string, through: number): void {
    const pending = this.#epochs.get(homeId);
    if (!pending) return;
    // Inference can complete out of order across cameras.
    for (const epoch of [...pending.keys()].sort((a, b) => a - b)) {
      if (epoch > through) break;
      const entry = pending.get(epoch);
      if (!entry) continue;
      clearTimeout(entry.deadline);
      pending.delete(epoch);
      this.#submitEpoch(entry);
    }
    if (!pending.size) this.#epochs.delete(homeId);
  }

  #submitEpoch(entry: EpochEntry): void {
    const epoch = entry.monotonicMs / this.#epochMs;
    if (epoch <= (this.#lastFlushedEpoch.get(entry.homeId) ?? -1)) return;
    this.#lastFlushedEpoch.set(entry.homeId, epoch);
    // Match the decoder's bound and retain recent evidence when the core stalls.
    const dropped = this.#submissions.length >= 3 ? this.#submissions.shift() : undefined;
    if (dropped) void this.#degrade(dropped, 'processing_busy', 'Dropped stale frame while the native core was busy.');
    this.#submissions.push(entry);
    void this.#drainSubmissions();
  }

  async #drainSubmissions(): Promise<void> {
    if (this.#submitting) return;
    this.#submitting = true;
    const generation = this.#generation;
    try {
      while (generation === this.#generation) {
        const entry = this.#submissions.shift();
        if (!entry) break;
        try {
          // A captured empty image is negative evidence. Loss, an invalidated
          // source or an unlocalizable detection is a missing observation.
          const accepted = [...entry.runs.values()].filter(value => this.#currentContribution(value));
          const observations = accepted.flatMap(value => entry.cameraObservations.get(value.run.camera.id) ?? []);
          const expected = this.#calibrated.get(entry.homeId);
          const incomplete = !expected || !accepted.length || accepted.length !== expected.size ||
            accepted.some(value => value.unlocalized || !expected.has(value.run.camera.id));
          const currentFrame = () => generation === this.#generation &&
            accepted.every(value => this.#currentContribution(value));
          await this.#options.sink.submit({
            homeId: entry.homeId,
            monotonicMs: entry.monotonicMs,
            observations,
            ...(incomplete ? {coverage: observations.length ? 'partial' : 'missing'} : {}),
          }, currentFrame);
          if (generation !== this.#generation) return;
          for (const {run, revision, cloud} of accepted) {
            if (cloud || revision <= run.failedRevision) continue;
            const current = this.#currentCamera(run);
            if (!current || (current.state === 'online' && !current.cloudFallbackActive &&
                this.#now() - run.lastHealthMs < 10_000)) continue;
            run.lastHealthMs = this.#now();
            await this.#options.runtime.updateCameraState(run.camera.homeId, run.camera.id,
              'online', {diagnostic: 'Local camera processing restored.', cloudFallbackActive: false});
          }
        } catch {
          if (generation !== this.#generation) return;
          await this.#degrade(entry, 'frame_rejected', 'Native core rejected the camera frame.');
        }
      }
    } finally {
      this.#submitting = false;
      if (this.#submissions.length > 0) void this.#drainSubmissions();
    }
  }

  async #degrade(entry: EpochEntry, healthIssue: CameraIssue, diagnostic: string): Promise<void> {
    await Promise.allSettled([...entry.runs.values()].map(({run, revision}) => {
      if (!this.#currentCamera(run) || revision < run.failedRevision) return;
      run.failedRevision = revision;
      return this.#options.runtime.updateCameraState(entry.homeId, run.camera.id, 'degraded', {healthIssue, diagnostic});
    }));
  }

  #currentContribution(value: Contribution): boolean {
    return this.#currentCamera(value.run) !== undefined &&
      (!value.cloud || this.#options.runtime.fallbackCurrent(value.cloud));
  }

  #currentCamera(run: CameraRun): EdgeCamera | undefined {
    if (run.signal.aborted ||
        this.#runs.get(`${run.camera.homeId}:${run.camera.id}`) !== run) return;
    const current = this.#options.runtime.camera(run.camera.homeId, run.camera.id);
    return current?.calibrated === true && sameSource(run.camera, current) ? current : undefined;
  }

  #rejectLate(run: CameraRun, frame: RawVideoFrame): boolean {
    const epoch = Math.floor(Number(frame.capturedAtMonotonicNs / 1_000_000n) / this.#epochMs);
    if (epoch > (this.#lastFlushedEpoch.get(run.camera.homeId) ?? -1)) return false;
    run.failedRevision = ++run.revision;
    void this.#options.runtime.updateCameraState(run.camera.homeId, run.camera.id,
      'degraded', {healthIssue: 'late_frame', diagnostic: 'Rejected late or out-of-order frame.'}).catch(() => undefined);
    return true;
  }

  #now(): number {
    return this.#options.nowMonotonicMs?.() ?? Number(process.hrtime.bigint() / 1_000_000n);
  }

  #advanceIdleHomes(): void {
    const now = this.#now();
    const epoch = Math.floor(now / this.#epochMs) - 1;
    for (const run of this.#runs.values()) {
      const {camera} = run;
      // A terminated decoder already reported its cause. Keep it until the next attempt.
      if (run.failed || now - run.lastDecodedMs < Math.max(3_000, 3_000 / camera.sampleFps) ||
          !this.#currentCamera(run)) continue;
      // A decoder may remain open forever without producing another frame.
      this.stopCamera(camera.homeId, camera.id);
      void this.#options.runtime.updateCameraState(camera.homeId, camera.id, 'offline',
        {diagnostic: 'Camera stopped delivering frames. Retrying locally.',
          cloudFallbackActive: false, healthIssue: 'no_frames'}).catch(() => undefined);
    }
    for (const home of this.#options.runtime.listHomes()) {
      if (this.#options.homeId && home.id !== this.#options.homeId) continue;
      // Retain normal inter-frame visibility; a silent camera cannot freeze time.
      if (epoch * this.#epochMs - (this.#lastObservedMs.get(home.id) ?? this.#startedAtMs) < 1000) continue;
      this.#flushThrough(home.id, epoch);
      this.#submitEpoch({
        homeId: home.id, monotonicMs: epoch * this.#epochMs,
        cameraObservations: new Map(), runs: new Map(),
      });
    }
  }

  #reconcile(): void {
    const eligible = new Set<string>();
    this.#calibrated.clear();
    for (const home of this.#options.runtime.listHomes()) {
      if (this.#options.homeId && home.id !== this.#options.homeId) continue;
      for (const camera of this.#options.runtime.cameras(home.id)) {
        if (camera.calibrated) {
          eligible.add(`${home.id}:${camera.id}`);
          this.startCamera(camera);
        }
      }
    }
    for (const [key, controller] of this.#controllers) {
      if (!eligible.has(key)) controller.abort();
    }
    for (const key of this.#runs.keys()) {
      if (!eligible.has(key)) this.#runs.delete(key);
    }
  }


}

function sameSource(left: EdgeCamera, right: EdgeCamera): boolean {
  return left.secretRef === right.secretRef && left.sourceKind === right.sourceKind &&
    left.calibrationId === right.calibrationId &&
    left.profileToken === right.profileToken && left.sampleFps === right.sampleFps;
}
