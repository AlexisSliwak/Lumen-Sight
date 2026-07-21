import type {EdgeCamera, PoseDetection, RawVideoFrame} from '../types.js';
import type {EdgeRuntime} from '../runtime.js';
import type {CameraCalibration, WorldPoseObservation} from './calibration.js';
import {poseToWorld} from './calibration.js';
import type {CloudInferenceClient} from './cloud-inference.js';
import type {PoseInference} from './inference.js';
import {OnvifClient} from './onvif.js';
import {FfmpegDecoder} from './rtsp.js';
import type {SecretStore} from './secret-store.js';
import {CameraAuthenticationError} from './camera-errors.js';

export interface CoreObservationFrame {
  readonly homeId: string;
  readonly monotonicMs: number;
  readonly observations: readonly (WorldPoseObservation & {
    readonly cameraId: string;
  })[];
}

export interface CoreObservationSink {
  submit(frame: CoreObservationFrame): Promise<void>;
}

export interface CalibrationProvider {
  calibration(homeId: string, cameraId: string): Promise<CameraCalibration | undefined>;
}

export interface CameraSupervisorOptions {
  readonly runtime: EdgeRuntime;
  readonly secrets: SecretStore;
  readonly inference: PoseInference;
  readonly calibrations: CalibrationProvider;
  readonly sink: CoreObservationSink;
  readonly cloudInference?: CloudInferenceClient;
  readonly ffmpegPath?: string;
  readonly epochMs?: number;
}

interface CameraSecret {
  readonly endpoint?: string;
  readonly stream_uri?: string;
  readonly username?: string;
  readonly password?: string;
}

interface EpochEntry {
  readonly homeId: string;
  readonly monotonicMs: number;
  readonly observations: Array<WorldPoseObservation & {readonly cameraId: string}>;
}

export class CameraSupervisor {
  readonly #options: CameraSupervisorOptions;
  readonly #controllers = new Map<string, AbortController>();
  readonly #epochs = new Map<string, EpochEntry>();
  readonly #epochMs: number;
  readonly #lastFlushedEpoch = new Map<string, number>();
  #flushTimer: NodeJS.Timeout | undefined;
  #reconcileTimer: NodeJS.Timeout | undefined;

  constructor(options: CameraSupervisorOptions) {
    this.#options = options;
    this.#epochMs = options.epochMs ?? 200;
  }

  start(): void {
    this.#reconcile();
    this.#reconcileTimer = setInterval(() => this.#reconcile(), 5000);
  }

  startHome(homeId: string): void {
    for (const camera of this.#options.runtime.snapshot(homeId).cameras) {
      this.startCamera(camera);
    }
  }

  startCamera(camera: EdgeCamera): void {
    const key = `${camera.homeId}:${camera.id}`;
    if (this.#controllers.has(key)) return;
    const controller = new AbortController();
    this.#controllers.set(key, controller);
    void this.#runCamera(camera, controller.signal).finally(() => {
      this.#controllers.delete(key);
    });
  }

  stopCamera(homeId: string, cameraId: string): void {
    this.#controllers.get(`${homeId}:${cameraId}`)?.abort();
  }

  stop(): void {
    for (const controller of this.#controllers.values()) controller.abort();
    this.#controllers.clear();
    clearTimeout(this.#flushTimer);
    clearInterval(this.#reconcileTimer);
    this.#flushTimer = undefined;
    this.#reconcileTimer = undefined;
  }

  async #runCamera(camera: EdgeCamera, signal: AbortSignal): Promise<void> {
    await this.#options.runtime.updateCameraState(
      camera.homeId,
      camera.id,
      'connecting',
      undefined,
      false,
    );
    try {
      const calibration = await this.#options.calibrations.calibration(
        camera.homeId,
        camera.id,
      );
      if (!calibration) throw new Error('Camera has no confirmed world calibration.');
      const streamUri = await this.#streamUri(camera, signal);
      const decoder = new FfmpegDecoder(camera.id, streamUri, {
        ...(this.#options.ffmpegPath ? {ffmpegPath: this.#options.ffmpegPath} : {}),
        fps: camera.sampleFps,
        width: 640,
        height: 640,
        queueCapacity: 3,
      });
      await this.#options.runtime.updateCameraState(
        camera.homeId,
        camera.id,
        'online',
        undefined,
        false,
      );
      let usingCloudFallback = false;
      for await (const frame of decoder.frames(signal)) {
        let detections: readonly PoseDetection[];
        try {
          detections = await this.#options.inference.infer(frame);
          if (usingCloudFallback) {
            usingCloudFallback = false;
            await this.#options.runtime.updateCameraState(
              camera.homeId,
              camera.id,
              'online',
              'Local inference restored.',
              false,
            );
          }
        } catch (localError) {
          const current = this.#options.runtime
            .snapshot(camera.homeId)
            .cameras.find((candidate) => candidate.id === camera.id);
          if (!current?.cloudFallbackAllowed || !this.#options.cloudInference) {
            throw localError;
          }
          if (!usingCloudFallback) {
            usingCloudFallback = true;
            await this.#options.runtime.updateCameraState(
              camera.homeId,
              camera.id,
              'degraded',
              'Using owner-approved encrypted cloud inference fallback.',
              true,
            );
          }
          detections = await this.#options.cloudInference.infer(
            camera.homeId,
            camera.id,
            frame,
          );
        }
        this.#enqueue(camera, frame, detections, calibration);
      }
    } catch (error) {
      if (signal.aborted) return;
      await this.#options.runtime.updateCameraState(
        camera.homeId,
        camera.id,
        error instanceof CameraAuthenticationError
          ? 'auth_error'
          : 'degraded',
        error instanceof Error ? error.message : 'Camera processing failed.',
        false,
      );
    }
  }

  #enqueue(
    camera: EdgeCamera,
    frame: RawVideoFrame,
    detections: readonly PoseDetection[],
    calibration: CameraCalibration,
  ): void {
    const monotonicMs = Number(frame.capturedAtMonotonicNs / 1_000_000n);
    const epoch = Math.floor(monotonicMs / this.#epochMs);
    const lastFlushed = this.#lastFlushedEpoch.get(camera.homeId) ?? -1;
    if (epoch <= lastFlushed) {
      void this.#options.runtime.updateCameraState(
        camera.homeId,
        camera.id,
        'degraded',
        'Rejected late or out-of-order frame.',
      );
      return;
    }
    const epochKey = `${camera.homeId}:${epoch}`;
    const entry = this.#epochs.get(epochKey) ?? {
      homeId: camera.homeId,
      monotonicMs: epoch * this.#epochMs,
      observations: [],
    };
    for (let index = 0; index < detections.length; index += 1) {
      const observation = poseToWorld(
        camera.id,
        frame.sequence,
        index,
        detections[index]!,
        calibration,
      );
      if (observation) entry.observations.push({...observation, cameraId: camera.id});
    }
    this.#epochs.set(epochKey, entry);
    for (const pending of [...this.#epochs.keys()]
      .filter((key) => key.startsWith(`${camera.homeId}:`))
      .map((key) => Number(key.slice(key.lastIndexOf(':') + 1)))
      .sort((a, b) => a - b)) {
      if (pending < epoch) void this.#flush(camera.homeId, pending);
    }
    clearTimeout(this.#flushTimer);
    this.#flushTimer = setTimeout(() => {
      const oldestKey = [...this.#epochs.keys()].sort((left, right) => {
        const leftEpoch = Number(left.slice(left.lastIndexOf(':') + 1));
        const rightEpoch = Number(right.slice(right.lastIndexOf(':') + 1));
        return leftEpoch - rightEpoch || left.localeCompare(right);
      })[0];
      if (oldestKey !== undefined) {
        const separator = oldestKey.lastIndexOf(':');
        void this.#flush(
          oldestKey.slice(0, separator),
          Number(oldestKey.slice(separator + 1)),
        );
      }
    }, this.#epochMs);
  }

  async #flush(homeId: string, epoch: number): Promise<void> {
    const key = `${homeId}:${epoch}`;
    const entry = this.#epochs.get(key);
    if (!entry || epoch <= (this.#lastFlushedEpoch.get(homeId) ?? -1)) return;
    this.#epochs.delete(key);
    this.#lastFlushedEpoch.set(homeId, epoch);
    await this.#options.sink.submit(entry);
  }

  #reconcile(): void {
    for (const home of this.#options.runtime.listHomes()) {
      for (const camera of this.#options.runtime.snapshot(home.id).cameras) {
        if (camera.calibrated) this.startCamera(camera);
      }
    }
  }

  async #streamUri(camera: EdgeCamera, signal: AbortSignal): Promise<string> {
    const secret = JSON.parse(
      await this.#options.secrets.get(camera.secretRef),
    ) as CameraSecret;
    if (camera.sourceKind === 'rtsp') {
      if (!secret.stream_uri) throw new Error('RTSP camera secret has no stream URI.');
      return withCredentials(secret.stream_uri, secret.username, secret.password);
    }
    if (!secret.endpoint || !secret.username || secret.password === undefined) {
      throw new Error('ONVIF camera secret is incomplete.');
    }
    const client = new OnvifClient(secret.endpoint, {
      username: secret.username,
      password: secret.password,
    });
    const profiles = await client.profiles(signal);
    const profile = profiles.find((value) => value.token === camera.profileToken);
    if (!profile) throw new Error('Configured ONVIF profile is no longer available.');
    const endpoints = await client.mediaEndpoints(signal);
    const endpoint = endpoints[0];
    if (!endpoint) throw new Error('ONVIF camera returned no media service endpoint.');
    const uri = await client.streamUri(endpoint, profile.token, profile.profile, signal);
    return withCredentials(uri, secret.username, secret.password);
  }
}

function withCredentials(
  address: string,
  username?: string,
  password?: string,
): string {
  const url = new URL(address);
  if (username && !url.username) url.username = username;
  if (password && !url.password) url.password = password;
  return url.toString();
}
