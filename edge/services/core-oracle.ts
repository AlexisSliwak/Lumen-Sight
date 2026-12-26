import {spawn, type ChildProcessByStdio} from 'node:child_process';
import {createInterface} from 'node:readline';
import type {Readable, Writable} from 'node:stream';
import type {CoreObservationFrame, CoreObservationSink} from './camera-supervisor.js';
import type {CoreFrameSource, EdgeRuntime, ZoneDemand, ZoneSight} from '../runtime.js';
import type {EdgeStore} from './store.js';
import type {EdgeOccupancy} from '../types.js';

interface CoreToken {
  readonly id: string;
  readonly section_id: string;
  readonly track_id: string;
  readonly entered_at_ms: number;
  readonly last_observed_at_ms: number;
  readonly expires_at_ms: number;
  readonly uncertain: boolean;
}

interface CoreCheckpoint {
  readonly captured_at_ms: number;
  readonly tokens: readonly CoreToken[];
}

interface CoreFrameResult {
  readonly type: 'runtime';
  readonly at_ms: number;
  readonly occupancy: ReadonlyArray<{
    readonly section_id: string;
    readonly name: string;
    readonly count: number;
    readonly uncertain_count?: number;
    readonly coverage_uncertain?: boolean;
    readonly inferred_occupancy_enabled?: boolean;
    readonly coverage?: 'covered' | 'partial' | 'blind';
    readonly uncertain: boolean;
    readonly outdoor: boolean;
    readonly expires_at_ms: number;
  }>;
  readonly zones: ReadonlyArray<{
    readonly zone_id: string;
    readonly active: boolean;
    readonly outdoor_occupancy: boolean;
    readonly reason: string;
    readonly transition: 'off' | 'pending_on' | 'on' | 'pending_off';
    readonly sight?: unknown;
  }>;
  readonly checkpoint: CoreCheckpoint;
}

interface CoreReply {
  readonly type: 'runtime' | 'ok' | 'error';
  readonly message?: string;
  readonly eye_observation_version?: number;
  readonly partial_frames?: boolean;
  readonly compact_frames?: boolean;
}

type Pending = {
  readonly resolve: (value: CoreReply) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: NodeJS.Timeout;
};

export interface CoreControlPort {
  reported(
    fixtureId: string,
    state: string,
    observedAtMs: number,
    causedByLumen: boolean,
  ): Promise<void>;
  mode(fixtureId: string, mode: string): Promise<void>;
  clear(sectionId: string): Promise<void>;
  reconcile(sectionId: string, count: number, observedAtMs: number): Promise<void>;
}

export interface NativeCoreOracleOptions {
  readonly homeId: string;
  readonly executable: string;
  readonly executableArguments?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly restartMinimumMs?: number;
  readonly worldPath: string;
  readonly store: EdgeStore;
  readonly runtime: EdgeRuntime;
}

export class NativeCoreOracle implements CoreObservationSink, CoreControlPort {
  readonly #options: NativeCoreOracleOptions;
  readonly #pending: Pending[] = [];
  #process: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  #session = Symbol();
  #starting: Promise<void> | undefined;
  #stderr = '';
  #stopped = false;
  #hasStarted = false;
  #eyeObservations = false;
  #partialFrames = false;
  #compactFrames = false;
  #restartAttempts = 0;
  #restartAfterMs = 0;

  constructor(options: NativeCoreOracleOptions) {
    this.#options = options;
    if (!Number.isSafeInteger(options.requestTimeoutMs ?? 10_000) || (options.requestTimeoutMs ?? 10_000) < 1) {
      throw new Error('Native core request timeout must be a positive integer.');
    }
    if (!Number.isSafeInteger(options.restartMinimumMs ?? 1_000) || (options.restartMinimumMs ?? 1_000) < 1) {
      throw new Error('Native core restart delay must be a positive integer.');
    }
  }

  async start(): Promise<void> {
    this.#stopped = false;
    if (this.#starting) return await this.#starting;
    if (this.#process) return;
    const starting = this.#start();
    this.#starting = starting;
    try {
      await starting;
      this.#hasStarted = true;
    } finally {
      if (this.#starting === starting) this.#starting = undefined;
    }
  }

  async #start(): Promise<void> {
    this.#stderr = '';
    this.#session = Symbol();
    const child = spawn(
      this.#options.executable,
      [...(this.#options.executableArguments ?? []), '--world', this.#options.worldPath],
      {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true},
    );
    this.#process = child;
    createInterface({input: child.stdout}).on('line', (line) => {
      if (this.#process !== child) return;
      const pending = this.#pending.shift();
      if (!pending) return;
      clearTimeout(pending.timeout);
      try {
        const reply = JSON.parse(line) as CoreReply;
        if (reply.type === 'error') {
          pending.reject(new Error(reply.message ?? 'Native core rejected the command.'));
        } else if (reply.type === 'ok' || reply.type === 'runtime') {
          pending.resolve(reply);
        } else {
          pending.reject(new Error('Native core returned an invalid reply.'));
        }
      } catch {
        pending.reject(new Error('Native core returned malformed JSON.'));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.#stderr = `${this.#stderr}${chunk}`.slice(-4096);
    });
    child.on('error', (error) => {
      if (this.#process === child) this.#fail(error);
    });
    child.stdin.on('error', (error) => {
      if (this.#process === child) this.#fail(error);
    });
    child.on('close', (code) => {
      if (this.#process !== child) return;
      this.#fail(
        new Error(
          `Native core stopped with code ${code ?? 'unknown'}${this.#stderr ? `: ${this.#stderr.trim()}` : ''}`,
        ),
      );
      this.#process = undefined;
      this.#delayRestart();
    });
    try {
      const ready = await this.#request('PING\n');
      if (ready.type !== 'ok') throw new Error('Native core did not acknowledge readiness.');
      this.#eyeObservations = ready.eye_observation_version === 1;
      this.#partialFrames = ready.partial_frames === true;
      this.#compactFrames = ready.compact_frames === true;
      await this.#restore();
      if (this.#process !== child || this.#stopped) throw new Error('Native core stopped during startup.');
    } catch (error) {
      if (this.#process === child) this.#terminate();
      throw error;
    }
  }

  stop(): void {
    this.#stopped = true;
    this.#terminate();
  }

  #terminate(): void {
    this.#process?.kill('SIGTERM');
    this.#process = undefined;
    this.#fail(new Error('Native core stopped.'));
    this.#delayRestart();
  }

  #delayRestart(): void {
    this.#restartAttempts += 1;
    this.#restartAfterMs = monotonicMs() + Math.min(30_000,
      (this.#options.restartMinimumMs ?? 1_000) * 2 ** Math.min(this.#restartAttempts - 1, 5));
  }

  async submit(frame: CoreObservationFrame, isCurrent?: () => boolean): Promise<void> {
    if (frame.homeId !== this.#options.homeId) {
      throw new Error('Native core received an observation for another home.');
    }
    if (!this.#process && !this.#stopped && this.#hasStarted && monotonicMs() >= this.#restartAfterMs) {
      await this.start();
    }
    if (!this.#eyeObservations && (frame.observations.length || frame.coverage)) {
      throw new Error('Native core does not support calibrated eye observations. Update the edge oracle.');
    }
    if (frame.coverage === 'partial' && !this.#partialFrames) {
      throw new Error('Native core does not support partial frames. Update the edge oracle.');
    }
    if (frame.coverage === 'missing' && frame.observations.length) throw new Error('Missing frames cannot contain observations.');
    if (frame.coverage === 'partial' && !frame.observations.length) throw new Error('Partial frames require observations.');
    const command = frame.coverage === 'missing' ? 'FRAME_UNKNOWN' :
      frame.coverage === 'partial' ? 'FRAME_PARTIAL' : 'FRAME';
    const format = this.#compactFrames ? ' COMPACT' : '';
    const lines = [`${command} ${frame.monotonicMs} ${frame.observations.length}${format}`];
    for (const observation of frame.observations) {
      const sight = observation.sight;
      lines.push([
        'OBS2',
        quote(this.#options.runtime.authoredCameraId(frame.homeId, observation.cameraId)),
        quote(observation.actorHint),
        ...observation.position,
        ...observation.gaze,
        observation.confidence,
        observation.posture,
        ...(sight ? [sight.mode, ...sight.eye, sight.errorM] : ['unknown']),
      ].join(' '));
    }
    const reply = await this.#request(`${lines.join('\n')}\n`);
    if (isCurrent && !isCurrent()) {
      // A superseded camera run must not influence later native tracking either.
      this.#terminate();
      throw new Error('Camera evidence was superseded before the native result arrived.');
    }
    if (reply.type !== 'runtime') {
      throw new Error('Native core returned no runtime frame.');
    }
    await this.#applyRuntimeFrame(reply as CoreFrameResult, frame.coverage === 'missing' ? 'missing' : 'fresh');
    this.#restartAttempts = 0;
  }

  async #applyRuntimeFrame(result: CoreFrameResult, source: CoreFrameSource): Promise<void> {
    if (result.zones.some((zone) => typeof zone.outdoor_occupancy !== 'boolean')) {
      throw new Error('Native zone demand is missing outdoor occupancy provenance.');
    }
    const evidenceBySection = new Map<string, number>();
    for (const token of result.checkpoint.tokens) {
      evidenceBySection.set(token.section_id, Math.max(
        evidenceBySection.get(token.section_id) ?? 0, token.last_observed_at_ms));
    }
    const occupancy = result.occupancy.map((section): EdgeOccupancy => ({
      homeId: this.#options.homeId,
      sectionId: section.section_id,
      name: section.name,
      count: section.count,
      ...(section.uncertain_count === undefined ? {} : {uncertainCount: section.uncertain_count}),
      ...(section.coverage_uncertain === undefined ? {} : {coverageUncertain: section.coverage_uncertain}),
      ...(section.coverage === undefined ? {} : {coverage: section.coverage}),
      ...(section.inferred_occupancy_enabled === undefined ? {} :
        {inferredOccupancyEnabled: section.inferred_occupancy_enabled}),
      confidence: section.uncertain ? 'uncertain' : 'confirmed',
      outdoor: section.outdoor,
      lastEvidenceMonotonicMs: evidenceBySection.get(section.section_id) ?? 0,
      ...(section.expires_at_ms > 0
        ? {expiresMonotonicMs: section.expires_at_ms}
        : {}),
    }));
    const demands = result.zones.map((zone): ZoneDemand => {
      const reason =
        zone.reason === 'direct_visibility' ||
        zone.reason === 'blind_occupancy' ||
        zone.reason === 'manual_override'
          ? zone.reason
          : 'none';
      const sight = parseSight(zone.zone_id, zone.sight);
      return {
        zoneId: zone.zone_id,
        ...(sight ? {sight} : {}),
        active: zone.active,
        outdoorOccupancy: zone.outdoor_occupancy === true,
        reason,
        transition:
          zone.transition === 'pending_on'
            ? 'turning_on'
            : zone.transition,
      };
    });
    this.#options.runtime.applyCoreFrame(
      this.#options.homeId, occupancy, demands, result.checkpoint, source, this.#session,
    );
  }

  async reported(
    fixtureId: string,
    state: string,
    observedAtMs: number,
    causedByLumen: boolean,
  ): Promise<void> {
    await this.#request(
      `REPORTED ${quote(fixtureId)} ${state} ${observedAtMs} ${causedByLumen ? 1 : 0}\n`,
    );
  }

  async mode(fixtureId: string, mode: string): Promise<void> {
    await this.#request(`MODE ${quote(fixtureId)} ${mode}\n`);
  }

  async clear(sectionId: string): Promise<void> {
    await this.#request(`CLEAR ${quote(sectionId)}\n`);
  }

  async reconcile(
    sectionId: string,
    count: number,
    observedAtMs: number,
  ): Promise<void> {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error('Occupancy reconciliation count must be a non-negative integer.');
    }
    const reply = await this.#request(
      `RECONCILE ${quote(sectionId)} ${count} ${observedAtMs}\n`,
    );
    if (reply.type !== 'runtime') {
      throw new Error('Native core returned no reconciled runtime frame.');
    }
    await this.#applyRuntimeFrame(reply as CoreFrameResult, 'reconcile');
  }

  async #restore(): Promise<void> {
    const stored = this.#options.store.coreCheckpoint(this.#options.homeId);
    if (!stored) return;
    const checkpoint = stored.value as CoreCheckpoint;
    if (
      !checkpoint ||
      !Number.isFinite(checkpoint.captured_at_ms) ||
      !Array.isArray(checkpoint.tokens)
    ) {
      throw new Error('Stored occupancy checkpoint is malformed.');
    }
    const elapsedMs = Math.max(0, Date.now() - stored.savedAtUnixMs);
    const nowMs = Number(process.hrtime.bigint() / 1_000_000n);
    const lines = [
      `RESTORE ${checkpoint.captured_at_ms} ${elapsedMs} ${nowMs} ${checkpoint.tokens.length}`,
      ...checkpoint.tokens.map((token) => [
        'TOKEN',
        quote(token.id),
        quote(token.section_id),
        quote(token.track_id),
        token.entered_at_ms,
        token.last_observed_at_ms,
        token.expires_at_ms,
        token.uncertain ? 1 : 0,
      ].join(' ')),
    ];
    await this.#request(`${lines.join('\n')}\n`);
  }

  async #request(command: string): Promise<CoreReply> {
    const child = this.#process;
    if (!child || child.stdin.destroyed) {
      throw new Error('Native core is not running.');
    }
    return await new Promise<CoreReply>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (this.#process !== child) return;
        // A late reply cannot be paired safely with the next queued request.
        this.#fail(new Error('Native core command timed out.'));
        this.#terminate();
      }, this.#options.requestTimeoutMs ?? 10_000);
      this.#pending.push({resolve, reject, timeout});
      child.stdin.write(command, (error) => {
        if (!error) return;
        const index = this.#pending.findIndex((pending) => pending.reject === reject);
        if (index >= 0) this.#pending.splice(index, 1);
        clearTimeout(timeout);
        reject(error);
      });
    });
  }

  #fail(error: Error): void {
    for (const pending of this.#pending.splice(0)) {
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }
}

function vector(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

/** Explicit projection keeps native track and actor identity off the diagnostics endpoint. */
function parseSight(zoneId: string, value: unknown): ZoneSight | undefined {
  if (!value || typeof value !== 'object' || !('state' in value)) return undefined;
  const {state} = value;
  if (state !== 'clear' && state !== 'blocked' && state !== 'uncertain' &&
      state !== 'empty' && state !== 'out_of_view') return undefined;
  const policy = 'policy' in value ? value.policy : undefined;
  return {
    zoneId,
    state,
    ...(policy === 'reachable' || policy === 'in_view' || policy === 'unknown' || policy === 'legacy'
      ? {policy} : {}),
    ...('camera_id' in value && typeof value.camera_id === 'string' && value.camera_id
      ? {cameraId: value.camera_id} : {}),
    ...('origin' in value && vector(value.origin) ? {origin: value.origin} : {}),
    ...('target' in value && vector(value.target) ? {target: value.target} : {}),
    ...('reflection' in value && vector(value.reflection) ? {reflection: value.reflection} : {}),
    ...('blocker_id' in value && typeof value.blocker_id === 'string' && value.blocker_id
      ? {blockerId: value.blocker_id} : {}),
    ...('error_m' in value && typeof value.error_m === 'number' && Number.isFinite(value.error_m)
      ? {errorM: value.error_m} : {}),
  };
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}
