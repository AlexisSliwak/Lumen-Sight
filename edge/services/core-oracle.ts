import {spawn, type ChildProcessByStdio} from 'node:child_process';
import {createInterface} from 'node:readline';
import type {Readable, Writable} from 'node:stream';
import type {CoreObservationFrame, CoreObservationSink} from './camera-supervisor.js';
import type {EdgeRuntime, ZoneDemand} from '../runtime.js';
import type {EdgeStore} from './store.js';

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
    readonly uncertain_count: number;
    readonly uncertain: boolean;
    readonly outdoor: boolean;
    readonly expires_at_ms: number;
  }>;
  readonly zones: ReadonlyArray<{
    readonly zone_id: string;
    readonly active: boolean;
    readonly reason: string;
    readonly transition: 'off' | 'pending_on' | 'on' | 'pending_off';
  }>;
  readonly checkpoint: CoreCheckpoint;
}

interface CoreReply {
  readonly type: 'runtime' | 'ok' | 'error';
  readonly message?: string;
}

type Pending = {
  readonly resolve: (value: CoreReply) => void;
  readonly reject: (error: Error) => void;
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
  readonly worldPath: string;
  readonly store: EdgeStore;
  readonly runtime: EdgeRuntime;
}

export class NativeCoreOracle implements CoreObservationSink, CoreControlPort {
  readonly #options: NativeCoreOracleOptions;
  readonly #pending: Pending[] = [];
  #process: ChildProcessByStdio<Writable, Readable, Readable> | undefined;
  #stderr = '';

  constructor(options: NativeCoreOracleOptions) {
    this.#options = options;
  }

  async start(): Promise<void> {
    if (this.#process) return;
    const child = spawn(
      this.#options.executable,
      ['--world', this.#options.worldPath],
      {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true},
    );
    this.#process = child;
    createInterface({input: child.stdout}).on('line', (line) => {
      const pending = this.#pending.shift();
      if (!pending) return;
      try {
        const reply = JSON.parse(line) as CoreReply;
        if (reply.type === 'error') {
          pending.reject(new Error(reply.message ?? 'Native core rejected the command.'));
        } else {
          pending.resolve(reply);
        }
      } catch {
        pending.reject(new Error('Native core returned malformed JSON.'));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.#stderr = `${this.#stderr}${chunk}`.slice(-4096);
    });
    child.on('error', (error) => this.#fail(error));
    child.on('close', (code) => {
      this.#fail(
        new Error(
          `Native core stopped with code ${code ?? 'unknown'}${this.#stderr ? `: ${this.#stderr.trim()}` : ''}`,
        ),
      );
      this.#process = undefined;
    });
    await this.#restore();
  }

  stop(): void {
    this.#process?.kill('SIGTERM');
    this.#process = undefined;
    this.#fail(new Error('Native core stopped.'));
  }

  async submit(frame: CoreObservationFrame): Promise<void> {
    if (frame.homeId !== this.#options.homeId) {
      throw new Error('Native core received an observation for another home.');
    }
    const lines = [`FRAME ${frame.monotonicMs} ${frame.observations.length}`];
    for (const observation of frame.observations) {
      lines.push([
        'OBS',
        quote(observation.cameraId),
        quote(observation.actorHint),
        ...observation.position,
        ...observation.gaze,
        observation.confidence,
        observation.posture,
      ].join(' '));
    }
    const reply = await this.#request(`${lines.join('\n')}\n`);
    if (reply.type !== 'runtime') {
      throw new Error('Native core returned no runtime frame.');
    }
    await this.#applyRuntimeFrame(reply as CoreFrameResult);
  }

  async #applyRuntimeFrame(result: CoreFrameResult): Promise<void> {
    for (const section of result.occupancy) {
      this.#options.runtime.checkpointOccupancy({
        homeId: this.#options.homeId,
        sectionId: section.section_id,
        name: section.name,
        count: section.count,
        confidence: section.uncertain ? 'uncertain' : 'confirmed',
        outdoor: section.outdoor,
        lastEvidenceMonotonicMs: result.at_ms,
        ...(section.expires_at_ms > 0
          ? {expiresMonotonicMs: section.expires_at_ms}
          : {}),
      });
    }
    const demands = result.zones.map((zone): ZoneDemand => {
      const reason =
        zone.reason === 'direct_visibility' ||
        zone.reason === 'blind_occupancy' ||
        zone.reason === 'manual_override'
          ? zone.reason
          : 'none';
      return {
        zoneId: zone.zone_id,
        active: zone.active,
        reason,
        transition:
          zone.transition === 'pending_on'
            ? 'turning_on'
            : zone.transition,
      };
    });
    await this.#options.runtime.applyZoneDemand(this.#options.homeId, demands);
    this.#options.store.saveCoreCheckpoint(
      this.#options.homeId,
      result.checkpoint,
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
    await this.#applyRuntimeFrame(reply as CoreFrameResult);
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
      this.#pending.push({resolve, reject});
      child.stdin.write(command, (error) => {
        if (!error) return;
        const index = this.#pending.findIndex((pending) => pending.reject === reject);
        if (index >= 0) this.#pending.splice(index, 1);
        reject(error);
      });
    });
  }

  #fail(error: Error): void {
    for (const pending of this.#pending.splice(0)) pending.reject(error);
  }
}

function quote(value: string): string {
  return JSON.stringify(value);
}
