import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {relative, resolve, sep} from 'node:path';
import {create as createTar} from 'tar';
import type {CaptureSpool, CompletedCaptureFrame} from './capture.js';
import type {CloudLink} from './cloud.js';
import type {
  RgbFallbackFrame,
  RgbOnlyDepthFallback,
} from './depth-anything.js';
import type {EdgeStore} from './store.js';
import type {WorldCache} from './world-cache.js';

export interface ReconstructionResult {
  readonly decision: 'commit' | 'pending' | 'reject';
  readonly worldRevision: number;
  readonly qualifiedFrames: number;
  readonly voxelCount: number;
  readonly previewRevision: number;
  readonly reasons: readonly string[];
  readonly previewPoints: readonly (readonly [number, number, number])[];
  readonly cloudSync: 'complete' | 'queued' | 'not_required';
}

export interface CaptureProcessor {
  finish(homeId: string, captureId: string): Promise<ReconstructionResult>;
}

export interface MappingReconstructionOptions {
  readonly executable: string;
  readonly executableArguments?: readonly string[];
  readonly workingDirectory: string;
  readonly captures: CaptureSpool;
  readonly store: EdgeStore;
  readonly rgbDepthFallback?: RgbOnlyDepthFallback;
  readonly cloud?: CloudLink;
  readonly worldCache?: WorldCache;
  readonly onWorldUpdated?: (
    homeId: string,
    worldPath: string,
    worldRevision: number,
  ) => Promise<void> | void;
  readonly onResult?: (
    homeId: string,
    captureId: string,
    result: ReconstructionResult,
  ) => Promise<void> | void;
}

interface NativeResult {
  readonly decision: 'commit' | 'pending' | 'reject';
  readonly world_revision: number;
  readonly qualified_frames: number;
  readonly voxel_count: number;
  readonly preview_revision: number;
  readonly reasons: readonly string[];
  readonly preview_points: readonly (readonly [number, number, number])[];
}

export class MappingReconstructionService implements CaptureProcessor {
  readonly #options: MappingReconstructionOptions;
  readonly #worlds = new Map<string, string>();
  readonly #running = new Map<string, Promise<ReconstructionResult>>();
  #flushing = false;

  constructor(options: MappingReconstructionOptions) {
    this.#options = options;
    options.cloud?.on('connected', () => {
      void this.flushPending().catch(() => {
        // The durable world outbox remains queued for the next reconnect.
      });
    });
  }

  setWorld(homeId: string, worldPath: string): void {
    this.#worlds.set(homeId, resolve(worldPath));
  }

  async finish(
    homeId: string,
    captureId: string,
  ): Promise<ReconstructionResult> {
    const key = `${homeId}\0${captureId}`;
    const active = this.#running.get(key);
    if (active) return await active;
    const operation = this.#finish(homeId, captureId);
    this.#running.set(key, operation);
    try {
      return await operation;
    } finally {
      this.#running.delete(key);
    }
  }

  async #finish(
    homeId: string,
    captureId: string,
  ): Promise<ReconstructionResult> {
    const worldPath = this.#worlds.get(homeId);
    if (!worldPath) {
      throw new Error('No active world is available for this mapping pass.');
    }
    const home = this.#options.store.home(homeId);
    if (!home) throw new Error(`Unknown home: ${homeId}`);
    const frames = this.#options.captures.completedFrames(captureId);
    const work = resolve(
      this.#options.workingDirectory,
      `${captureId}-${process.pid}`,
    );
    await rm(work, {recursive: true, force: true});
    await mkdir(work, {recursive: true, mode: 0o700});
    try {
      const materialized = await this.#materializeFrames(
        captureId,
        frames,
        work,
      );
      if (materialized.records.length === 0) {
        const result: ReconstructionResult = {
          decision: 'pending',
          worldRevision: home.worldRevision,
          qualifiedFrames: 0,
          voxelCount: 0,
          previewRevision: 0,
          reasons:
            materialized.reasons.length > 0
              ? materialized.reasons
              : ['metric_depth_unavailable'],
          previewPoints: [],
          cloudSync: 'not_required',
        };
        await this.#options.onResult?.(homeId, captureId, result);
        this.#options.captures.purgeCompleted(captureId);
        return result;
      }
      const manifest = resolve(work, 'frames.lumen-capture');
      await writeFile(
        manifest,
        materialized.records.join('\n') + '\n',
        {mode: 0o600},
      );
      const native = await runNative(
        this.#options.executable,
        [
          ...(this.#options.executableArguments ?? []),
          '--world',
          worldPath,
          '--frames',
          manifest,
          '--capture',
          captureId,
          '--world-revision',
          String(home.worldRevision),
        ],
      );
      let cloudSync: ReconstructionResult['cloudSync'] = 'not_required';
      if (native.decision === 'commit') {
        if (native.world_revision !== home.worldRevision + 1) {
          throw new Error(
            'Reconstruction returned a non-contiguous world revision.',
          );
        }
        const archive =
          this.#options.worldCache || this.#options.cloud
            ? await this.#archiveWorld(
                homeId,
                native.world_revision,
                worldPath,
              )
            : undefined;
        if (this.#options.worldCache && archive) {
          await this.#options.worldCache.installContent(
            archive.digest,
            archive.content,
          );
          this.#options.store.setWorldDigest(homeId, archive.digest);
        }
        if (this.#options.cloud) {
          if (!archive) {
            throw new Error(
              'Reconstructed world archive was not materialized.',
            );
          }
          this.#options.store.enqueueWorldCommit({
            homeId,
            baseRevision: home.worldRevision,
            worldRevision: native.world_revision,
            archivePath: archive.path,
          });
          cloudSync = 'queued';
        }
        await this.#options.onWorldUpdated?.(
          homeId,
          worldPath,
          native.world_revision,
        );
        if (this.#options.cloud?.connected) {
          await this.flushPending();
          cloudSync = this.#options.store
            .pendingWorldCommits(homeId)
            .some((value) => value.worldRevision === native.world_revision)
            ? 'queued'
            : 'complete';
        } else if (!this.#options.cloud && archive) {
          await rm(archive.path, {force: true});
        }
      }
      const result: ReconstructionResult = {
        decision: native.decision,
        worldRevision: native.world_revision,
        qualifiedFrames: native.qualified_frames,
        voxelCount: native.voxel_count,
        previewRevision: native.preview_revision,
        reasons: native.reasons,
        previewPoints: native.preview_points,
        cloudSync,
      };
      await this.#options.onResult?.(homeId, captureId, result);
      this.#options.captures.purgeCompleted(captureId);
      return result;
    } finally {
      await rm(work, {recursive: true, force: true});
    }
  }

  async flushPending(): Promise<void> {
    if (this.#flushing || !this.#options.cloud?.connected) return;
    this.#flushing = true;
    try {
      for (const commit of this.#options.store.pendingWorldCommits()) {
        const content = await readFile(commit.archivePath);
        const receipt = await this.#options.cloud.uploadWorld(
          commit.homeId,
          commit.baseRevision,
          content,
          `mapping-world-${commit.homeId}-${commit.worldRevision}`,
        );
        if (receipt.worldRevision !== commit.worldRevision) {
          throw new Error(
            'Cloud acknowledged an unexpected reconstructed world revision.',
          );
        }
        this.#options.store.setWorldDigest(commit.homeId, receipt.digest);
        this.#options.store.acknowledgeWorldCommit(commit.id);
        await rm(commit.archivePath, {force: true});
      }
    } finally {
      this.#flushing = false;
    }
  }

  async #materializeFrames(
    captureId: string,
    frames: readonly CompletedCaptureFrame[],
    directory: string,
  ): Promise<{
    readonly records: string[];
    readonly reasons: readonly string[];
  }> {
    const records: string[] = [];
    const rgbCandidates: Array<{
      readonly frame: CompletedCaptureFrame;
      readonly width: number;
      readonly height: number;
      readonly timestamp: number;
      readonly confidence: number;
      readonly transform: readonly number[];
      readonly cameraIntrinsics: readonly number[];
    }> = [];
    for (const frame of frames) {
      const metadata = frame.metadata;
      if (
        metadata.metric_depth !== true ||
        metadata.depth_format !== 'float32_meters'
      ) {
        if (
          this.#options.rgbDepthFallback &&
          metadata.metric_depth === false &&
          metadata.rgb_format === 'jpeg'
        ) {
          const confidence =
            typeof metadata.pose_confidence === 'number'
              ? metadata.pose_confidence
              : 0;
          if (
            Number.isFinite(confidence) &&
            confidence >= 0.8 &&
            confidence <= 1 &&
            Array.isArray(metadata.pose_transform_column_major) &&
            Array.isArray(metadata.intrinsics_column_major)
          ) {
            rgbCandidates.push({
              frame,
              width: positiveInteger(metadata.width, 'width'),
              height: positiveInteger(metadata.height, 'height'),
              timestamp: nonNegativeInteger(
                metadata.timestamp_ns,
                'timestamp_ns',
              ),
              confidence,
              transform: finiteArray(
                metadata.pose_transform_column_major,
                16,
                'pose_transform_column_major',
              ),
              cameraIntrinsics: finiteArray(
                metadata.intrinsics_column_major,
                9,
                'intrinsics_column_major',
              ),
            });
          }
        }
        continue;
      }
      const depthWidth = positiveInteger(metadata.depth_width, 'depth_width');
      const depthHeight = positiveInteger(metadata.depth_height, 'depth_height');
      const depthStride = positiveInteger(
        metadata.depth_bytes_per_row,
        'depth_bytes_per_row',
      );
      const rgbWidth = positiveInteger(metadata.width, 'width');
      const rgbHeight = positiveInteger(metadata.height, 'height');
      const timestamp = nonNegativeInteger(metadata.timestamp_ns, 'timestamp_ns');
      const confidence = finiteNumber(
        metadata.pose_confidence,
        'pose_confidence',
      );
      const transform = finiteArray(
        metadata.pose_transform_column_major,
        16,
        'pose_transform_column_major',
      );
      const cameraIntrinsics = finiteArray(
        metadata.intrinsics_column_major,
        9,
        'intrinsics_column_major',
      );
      const payload = this.#options.captures.readFrame(
        captureId,
        frame.frameId,
      );
      if (payload.length < 8) {
        throw new Error('Capture frame payload is truncated.');
      }
      const rgbBytes = payload.readUInt32BE(0);
      const depthBytes = payload.readUInt32BE(4);
      if (
        8 + rgbBytes + depthBytes !== payload.length ||
        depthBytes !== depthStride * depthHeight ||
        depthBytes !== Number(metadata.depth_bytes)
      ) {
        throw new Error('Capture payload byte counts do not match metadata.');
      }
      const depthPath = resolve(
        directory,
        `${String(frame.frameSequence).padStart(8, '0')}-${frame.frameId}.depth`,
      );
      await writeFile(
        depthPath,
        payload.subarray(8 + rgbBytes),
        {mode: 0o600},
      );
      records.push(frameRecord({
        timestamp,
        confidence,
        depthWidth,
        depthHeight,
        depthStride,
        rgbWidth,
        rgbHeight,
        cameraIntrinsics,
        transform,
        depthPath,
      }));
    }
    if (records.length > 0 || !this.#options.rgbDepthFallback) {
      return {
        records,
        reasons:
          records.length > 0 ? [] : ['metric_depth_unavailable'],
      };
    }

    const fallbackInput: RgbFallbackFrame[] = [];
    for (const candidate of evenlyBounded(rgbCandidates, 32)) {
      const payload = this.#options.captures.readFrame(
        captureId,
        candidate.frame.frameId,
      );
      if (payload.length < 8) {
        throw new Error('Capture frame payload is truncated.');
      }
      const rgbBytes = payload.readUInt32BE(0);
      const depthBytes = payload.readUInt32BE(4);
      if (
        depthBytes !== 0 ||
        8 + rgbBytes !== payload.length ||
        rgbBytes === 0 ||
        rgbBytes > 16 * 1024 * 1024
      ) {
        throw new Error('RGB-only capture payload byte counts are invalid.');
      }
      fallbackInput.push({
        frameId: candidate.frame.frameId,
        frameSequence: candidate.frame.frameSequence,
        timestampNs: candidate.timestamp,
        width: candidate.width,
        height: candidate.height,
        encodedRgb: payload.subarray(8),
        poseConfidence: candidate.confidence,
        transformColumnMajor: candidate.transform,
        intrinsicsColumnMajor: candidate.cameraIntrinsics,
      });
    }
    const fallback = await this.#options.rgbDepthFallback.reconstruct(
      fallbackInput,
    );
    for (const frame of fallback.frames) {
      const depthStride = frame.depthWidth * 4;
      const depthBytes = Buffer.allocUnsafe(
        depthStride * frame.depthHeight,
      );
      for (let index = 0; index < frame.depthMeters.length; index += 1) {
        depthBytes.writeFloatLE(frame.depthMeters[index]!, index * 4);
      }
      const depthPath = resolve(
        directory,
        `${String(frame.frameSequence).padStart(8, '0')}-${frame.frameId}.depth`,
      );
      await writeFile(depthPath, depthBytes, {mode: 0o600});
      records.push(frameRecord({
        timestamp: frame.timestampNs,
        confidence: frame.poseConfidence,
        depthWidth: frame.depthWidth,
        depthHeight: frame.depthHeight,
        depthStride,
        rgbWidth: frame.rgbWidth,
        rgbHeight: frame.rgbHeight,
        cameraIntrinsics: frame.intrinsicsColumnMajor,
        transform: frame.transformColumnMajor,
        depthPath,
      }));
    }
    return {records, reasons: fallback.reasons};
  }

  async #archiveWorld(
    homeId: string,
    revision: number,
    worldPath: string,
  ): Promise<{
    readonly path: string;
    readonly content: Buffer;
    readonly digest: string;
  }> {
    const directory = resolve(
      this.#options.workingDirectory,
      'world-outbox',
      homeId,
    );
    await mkdir(directory, {recursive: true, mode: 0o700});
    const archive = resolve(directory, `${revision}.lumenworld.tar`);
    const temporary = `${archive}.tmp-${process.pid}`;
    await rm(temporary, {force: true});
    await createTar(
      {
        cwd: worldPath,
        file: temporary,
        portable: true,
        noMtime: true,
        noPax: true,
        gzip: false,
      },
      await regularWorldFiles(worldPath),
    );
    const content = await readFile(temporary);
    if (content.length === 0 || content.length > 64 * 1024 * 1024) {
      await rm(temporary, {force: true});
      throw new Error('Reconstructed world archive exceeds the upload limit.');
    }
    const digest = createHash('sha256').update(content).digest('hex');
    if (!/^[a-f0-9]{64}$/u.test(digest)) {
      throw new Error('Reconstructed world archive could not be checksummed.');
    }
    await rm(archive, {force: true});
    await rename(temporary, archive);
    return {path: archive, content, digest};
  }
}

async function regularWorldFiles(root: string): Promise<string[]> {
  const absoluteRoot = resolve(root);
  const pending = [absoluteRoot];
  const files: string[] = [];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const entries = await readdir(directory, {withFileTypes: true});
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) {
        throw new Error('Active worlds may not contain symbolic links.');
      }
      if (metadata.isDirectory()) {
        pending.push(path);
      } else if (metadata.isFile() && metadata.nlink === 1) {
        const name = relative(absoluteRoot, path).split(sep).join('/');
        if (
          name.length === 0 ||
          name.startsWith('../') ||
          name.includes('/../') ||
          !ustarPathSupported(name)
        ) {
          throw new Error(
            'Active world path is unsafe or cannot be represented as POSIX ustar.',
          );
        }
        files.push(name);
      } else {
        throw new Error(
          'Active worlds may contain only regular, single-link files.',
        );
      }
    }
  }
  files.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  if (files.length === 0) {
    throw new Error('Active world project is empty.');
  }
  return files;
}

function ustarPathSupported(name: string): boolean {
  if (
    name.includes('\0') ||
    name.includes('\\') ||
    name.includes(':') ||
    Buffer.byteLength(name, 'utf8') > 255
  ) {
    return false;
  }
  const parts = name.split('/');
  if (
    parts.length === 0 ||
    parts.length > 64 ||
    parts.some((part) => part.length === 0 || part === '.' || part === '..')
  ) {
    return false;
  }
  if (Buffer.byteLength(name, 'utf8') <= 100) return true;
  for (let index = name.lastIndexOf('/'); index > 0; index = name.lastIndexOf('/', index - 1)) {
    if (
      Buffer.byteLength(name.slice(0, index), 'utf8') <= 155 &&
      Buffer.byteLength(name.slice(index + 1), 'utf8') <= 100
    ) {
      return true;
    }
  }
  return false;
}

async function runNative(
  executable: string,
  arguments_: readonly string[],
): Promise<NativeResult> {
  const child = spawn(executable, arguments_, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = `${stdout}${chunk}`.slice(-2 * 1024 * 1024);
  });
  child.stderr.on('data', (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-16 * 1024);
  });
  const code = await new Promise<number>((resolvePromise, reject) => {
    child.once('error', reject);
    child.once('close', (value) => resolvePromise(value ?? 1));
  });
  if (code !== 0 && code !== 2) {
    throw new Error(
      `Native reconstruction failed${stderr.trim() ? `: ${stderr.trim()}` : '.'}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim()) as unknown;
  } catch {
    throw new Error('Native reconstruction returned malformed JSON.');
  }
  return nativeResult(value);
}

function nativeResult(value: unknown): NativeResult {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Native reconstruction result is invalid.');
  }
  const result = value as Record<string, unknown>;
  const decision = result.decision;
  if (
    decision !== 'commit' &&
    decision !== 'pending' &&
    decision !== 'reject'
  ) {
    throw new Error('Native reconstruction decision is invalid.');
  }
  const preview = Array.isArray(result.preview_points)
    ? result.preview_points.map((point) => {
        const values = finiteArray(point, 3, 'preview_point');
        return [values[0]!, values[1]!, values[2]!] as const;
      })
    : [];
  if (preview.length > 512) {
    throw new Error('Native reconstruction preview exceeds its bound.');
  }
  return {
    decision,
    world_revision: nonNegativeInteger(
      result.world_revision,
      'world_revision',
    ),
    qualified_frames: nonNegativeInteger(
      result.qualified_frames,
      'qualified_frames',
    ),
    voxel_count: nonNegativeInteger(result.voxel_count, 'voxel_count'),
    preview_revision: nonNegativeInteger(
      result.preview_revision,
      'preview_revision',
    ),
    reasons: Array.isArray(result.reasons)
      ? result.reasons.map(String).slice(0, 32)
      : [],
    preview_points: preview,
  };
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be finite.`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
  const number = finiteNumber(value, label);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return number;
}

function positiveInteger(value: unknown, label: string): number {
  const number = nonNegativeInteger(value, label);
  if (number === 0) throw new Error(`${label} must be positive.`);
  return number;
}

function finiteArray(
  value: unknown,
  length: number,
  label: string,
): number[] {
  if (!Array.isArray(value) || value.length !== length) {
    throw new Error(`${label} must contain ${length} values.`);
  }
  return value.map((entry) => finiteNumber(entry, label));
}

function frameRecord(input: {
  readonly timestamp: number;
  readonly confidence: number;
  readonly depthWidth: number;
  readonly depthHeight: number;
  readonly depthStride: number;
  readonly rgbWidth: number;
  readonly rgbHeight: number;
  readonly cameraIntrinsics: readonly number[];
  readonly transform: readonly number[];
  readonly depthPath: string;
}): string {
  return [
    'FRAME',
    String(input.timestamp),
    String(input.confidence),
    '1',
    String(input.depthWidth),
    String(input.depthHeight),
    String(input.depthStride),
    String(input.rgbWidth),
    String(input.rgbHeight),
    String(input.cameraIntrinsics[0]),
    String(input.cameraIntrinsics[4]),
    String(input.cameraIntrinsics[6]),
    String(input.cameraIntrinsics[7]),
    ...input.transform.map(String),
    JSON.stringify(input.depthPath),
  ].join(' ');
}

function evenlyBounded<T>(
  values: readonly T[],
  maximum: number,
): T[] {
  if (values.length <= maximum) return [...values];
  const result: T[] = [];
  for (let index = 0; index < maximum; index += 1) {
    const source = Math.round(
      (index * (values.length - 1)) / (maximum - 1),
    );
    result.push(values[source]!);
  }
  return result;
}
