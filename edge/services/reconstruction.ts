import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {endianness} from 'node:os';
import {relative, resolve, sep} from 'node:path';
import {create as createTar} from 'tar';
import {RevisionConflictError} from '../runtime.js';
import type {CaptureSpool, CompletedCaptureFrame} from './capture.js';
import {registerPass} from './pass-registration.js';
import type {CloudLink} from './cloud.js';
import type {
  RgbFallbackFrame,
  RgbOnlyDepthFallback,
} from './depth-anything.js';
import type {EdgeStore} from './store.js';
import type {WorldCache} from './world-cache.js';
import {prepareWorldReplacement, type PreparedWorldActivation} from './active-world.js';
import {InactiveEdgeLeaseError} from './authored-world.js';

export interface ReconstructionResult {
  readonly decision: 'commit' | 'pending' | 'reject';
  readonly worldRevision: number;
  readonly qualifiedFrames: number;
  readonly voxelCount: number;
  readonly previewRevision: number;
  readonly reasons: readonly string[];
  readonly previewPoints: readonly (readonly [number, number, number])[];
  readonly cloudSync: 'complete' | 'queued' | 'not_required';
  readonly finalSequence?: number;
  readonly reviewDigest?: string;
  readonly registrationErrorM?: number;
}

export interface CaptureProcessor {
  capabilities?(homeId: string): {homeId: string; worldRevision: number;
    rgbDepthFallback: boolean; registrationRequired: boolean; activeLease: boolean};
  discardPreview?(homeId: string, captureId: string): void;
  finish(homeId: string, captureId: string, review?: {digest?: string}): Promise<ReconstructionResult>;
  completedResult?(homeId: string, captureId: string): ReconstructionResult | undefined;
}

export interface MappingReconstructionOptions {
  readonly executable: string;
  readonly executableArguments?: readonly string[];
  readonly workingDirectory: string;
  readonly captures: CaptureSpool;
  readonly store: EdgeStore;
  readonly rgbDepthFallback?: RgbOnlyDepthFallback;
  readonly cloud?: Pick<CloudLink, 'connected' | 'uploadWorld'> & {
    on(event: 'connected', listener: () => void): void;
    emit(event: 'resync-required', homeId: string): void;
  };
  readonly worldCache?: WorldCache;
  readonly onWorldUpdated?: (
    homeId: string,
    worldPath: string,
    worldRevision: number,
  ) => Promise<PreparedWorldActivation | void> | void;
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

  capabilities(homeId: string) {
    const home = this.#options.store.home(homeId);
    if (!home) throw new Error('Mapping property is unavailable.');
    return {homeId, worldRevision: home.worldRevision, registrationRequired: home.worldRevision > 0,
      rgbDepthFallback: Boolean(this.#options.rgbDepthFallback), activeLease: this.#options.store.activeLease()};
  }

  discardPreview(homeId: string, captureId: string): void {
    const capture = this.#options.captures.session(captureId);
    if (capture.homeId !== homeId || capture.state !== 'complete' ||
        this.#running.has(`${homeId}\0${captureId}`) || this.completedResult(homeId, captureId)) {
      throw new Error('Capture is already processed or still in use.');
    }
    this.#options.captures.purgeCompleted(captureId);
  }

  completedResult(homeId: string, captureId: string): ReconstructionResult | undefined {
    const stored = this.#options.store.commandResult(captureReceiptKey(homeId, captureId));
    if (stored === undefined) return undefined;
    const value: unknown = JSON.parse(stored);
    if (!value || typeof value !== 'object' || !('native' in value) || !('cloudSync' in value)) {
      throw new Error('Stored capture completion is invalid.');
    }
    const sync = value.cloudSync;
    if (sync !== 'complete' && sync !== 'queued' && sync !== 'not_required') {
      throw new Error('Stored capture synchronization state is invalid.');
    }
    const native = nativeResult(value.native);
    const result = reconstructionResult(native, sync === 'queued' &&
      !this.#options.store.pendingWorldCommits(homeId).some(
        (commit) => commit.worldRevision === native.world_revision,
      ) ? 'complete' : sync);
    // Legacy receipts did not include the sealed frame count. Never infer it
    // from the qualified count, which intentionally excludes low-quality poses.
    return 'finalSequence' in value
      ? {...result, finalSequence: nonNegativeInteger(value.finalSequence, 'final_sequence')}
      : result;
  }

  async finish(
    homeId: string,
    captureId: string,
    review?: {digest?: string},
  ): Promise<ReconstructionResult> {
    const key = `${homeId}\0${captureId}`;
    const active = this.#running.get(key);
    if (active) return await active;
    // Receipts survive payload expiry and capture-ID reuse by another home.
    const release = this.completedResult(homeId, captureId)
      ? () => {}
      : this.#options.captures.retain(captureId, homeId);
    try {
      const authority = this.#options.store.authorityGeneration;
      const operation = this.#options.store.serializeWorldMutation(homeId,
        () => this.#finish(homeId, captureId, authority, review));
      this.#running.set(key, operation);
      return await operation;
    } finally {
      this.#running.delete(key);
      release();
    }
  }

  async #finish(
    homeId: string,
    captureId: string,
    authority: number,
    review?: {digest?: string},
  ): Promise<ReconstructionResult> {
    const completed = this.completedResult(homeId, captureId);
    if (completed) {
      await this.#options.onResult?.(homeId, captureId, completed);
      // Capture IDs can be reused by another home after payload retention ends.
      // Replaying the old home's receipt must not purge the newer pass.
      let retainedHome: string | undefined;
      try { retainedHome = this.#options.captures.session(captureId).homeId; }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'Unknown capture_id.') throw error;
      }
      if (retainedHome === homeId) this.#options.captures.purgeCompleted(captureId);
      return completed;
    }
    const activeWorldPath = this.#worlds.get(homeId);
    if (!activeWorldPath) {
      throw new Error('No active world is available for this mapping pass.');
    }
    const home = this.#options.store.home(homeId);
    if (!home) throw new Error(`Unknown home: ${homeId}`);
    if (!this.#options.store.activeLease(authority)) throw new InactiveEdgeLeaseError();
    if (this.#options.captures.session(captureId).homeId !== homeId) {
      throw new Error('Mapping capture belongs to another home.');
    }
    const frames = this.#options.captures.completedFrames(captureId);
    const finalSequence = frames.length;
    if (frames.some((frame, index) => index !== frame.frameSequence)) {
      throw new Error('The completed mapping pass has a sequence gap.');
    }
    const registration = registerPass(frames, home.worldRevision);
    const work = resolve(
      this.#options.workingDirectory,
      `${captureId}-${process.pid}`,
    );
    await rm(work, {recursive: true, force: true});
    await mkdir(work, {recursive: true, mode: 0o700});
    let unqueuedArchive: string | undefined;
    try {
      const materialized = registration.ok
        ? await this.#materializeFrames(captureId, frames, work, registration.transform)
        : {records: [], reasons: [registration.reason]};
      if (!this.#options.store.activeLease(authority)) throw new InactiveEdgeLeaseError();
      if (materialized.records.length === 0) {
        const result: ReconstructionResult = {
          decision: 'pending', finalSequence,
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
        this.#options.store.recordCommand(captureReceiptKey(homeId, captureId), homeId, {
          finalSequence, native: {decision: result.decision, world_revision: result.worldRevision,
            qualified_frames: 0, voxel_count: 0, preview_revision: 0,
            reasons: result.reasons, preview_points: []}, cloudSync: result.cloudSync,
        });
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
      // A rejecting native pass or activation gate must leave the current
      // runtime world intact. Production installs the candidate via its callback.
      const worldPath = resolve(work, 'candidate.lumenworld');
      await cp(activeWorldPath, worldPath, {recursive: true, force: false, errorOnExist: true});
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
      if (!this.#options.store.activeLease(authority)) throw new InactiveEdgeLeaseError();
      let cloudSync: ReconstructionResult['cloudSync'] = 'not_required';
      if (native.decision === 'commit') {
        if (native.world_revision !== home.worldRevision + 1) {
          throw new Error(
            'Reconstruction returned a non-contiguous world revision.',
          );
        }
        const archive =
          review || this.#options.worldCache || this.#options.cloud
            ? await this.#archiveWorld(
                homeId,
                native.world_revision,
                worldPath,
              )
            : undefined;
        unqueuedArchive = archive?.path;
        if (review && archive) {
          // A review is bound to the immutable pass and exact prospective world.
          // Rebuild in a private directory on approval, so a crash cannot orphan
          // a candidate, and any changed inputs require another explicit review.
          const reviewDigest = createHash('sha256').update(JSON.stringify(
            [homeId, captureId, home.worldRevision, home.configRevision, finalSequence, archive.digest],
          )).digest('hex');
          if (review.digest !== reviewDigest) {
            return {...reconstructionResult(native, 'not_required'), decision: 'pending',
              worldRevision: home.worldRevision, reasons: ['review_required'], finalSequence, reviewDigest,
              ...(registration.ok && registration.residualM !== undefined
                ? {registrationErrorM: registration.residualM} : {})};
          }
        }
        if (this.#options.cloud && archive) {
          this.#options.store.assertWorldCapacity(archive.content.byteLength);
        }
        if (this.#options.worldCache && archive) {
          await this.#options.worldCache.installContent(
            archive.digest,
            archive.content,
          );
        }
        if (this.#options.cloud && !archive) {
          throw new Error(
            'Reconstructed world archive was not materialized.',
          );
        }
        if (!this.#options.store.activeLease(authority)) throw new InactiveEdgeLeaseError();
        const activation = this.#options.onWorldUpdated
          ? await this.#options.onWorldUpdated(homeId, worldPath, native.world_revision)
          : await prepareWorldReplacement(activeWorldPath, worldPath);
        try {
          this.#options.store.transaction(() => {
            if (!this.#options.store.activeLease(authority)) throw new InactiveEdgeLeaseError();
            activation?.validate?.();
            const current = this.#options.store.home(homeId);
            if (!current || current.worldRevision !== home.worldRevision) {
              throw new Error('The base world changed during reconstruction.');
            }
            if (review && current.configRevision !== home.configRevision) {
              throw new RevisionConflictError(home.configRevision, current.configRevision);
            }
            if (activation?.configuration) this.#options.store.pruneWorldRuntime(homeId,
              activation.configuration.zones.map((zone) => zone.id),
              activation.configuration.sections.map((section) => section.id));
            if (this.#options.cloud && archive) {
              this.#options.store.enqueueWorldCommit({
                homeId,
                baseRevision: home.worldRevision,
                worldRevision: native.world_revision,
                archivePath: archive.path,
                archiveBytes: archive.content.byteLength,
                archiveDigest: archive.digest,
              });
              cloudSync = 'queued';
            }
            this.#options.store.upsertHome({...current, worldRevision: native.world_revision});
            if (this.#options.worldCache && archive) {
              this.#options.store.setWorldDigest(homeId, archive.digest);
            }
            this.#options.store.recordCommand(captureReceiptKey(homeId, captureId), homeId,
              {native, cloudSync, finalSequence});
          });
        } catch (error) {
          await activation?.rollback();
          throw error;
        }
        // Once committed, the outbox owns this archive across failures and restarts.
        if (this.#options.cloud) unqueuedArchive = undefined;
        await activation?.commit();
        if (this.#options.cloud?.connected) {
          await this.flushPending().catch(() => {
            // Local reconstruction is already committed; retry its durable outbox.
          });
          cloudSync = this.#options.store
            .pendingWorldCommits(homeId)
            .some((value) => value.worldRevision === native.world_revision)
            ? 'queued'
            : 'complete';
        }
      }
      const result = {...reconstructionResult(native, cloudSync), finalSequence};
      if (native.decision !== 'commit') {
        this.#options.store.recordCommand(captureReceiptKey(homeId, captureId), homeId,
          {native, cloudSync, finalSequence});
      }
      await this.#options.onResult?.(homeId, captureId, result);
      this.#options.captures.purgeCompleted(captureId);
      return result;
    } finally {
      await Promise.all([
        rm(work, {recursive: true, force: true}),
        unqueuedArchive ? rm(unqueuedArchive, {force: true}) : undefined,
      ]);
    }
  }

  async flushPending(): Promise<void> {
    if (this.#flushing || !this.#options.cloud?.connected) return;
    this.#flushing = true;
    try {
      // A local commit can enqueue another revision while an upload awaits its
      // acknowledgement. Drain again before releasing the single sender.
      while (this.#options.cloud.connected) {
        const commits = this.#options.store.pendingWorldCommits();
        if (commits.length === 0) break;
        for (const commit of commits) {
          if (!this.#options.cloud.connected) return;
          const content = await readArchive(commit.archivePath, commit.archiveBytes);
          const digest = createHash('sha256').update(content).digest('hex');
          if (commit.archiveDigest !== undefined && commit.archiveDigest !== digest) {
            throw new Error('Queued world archive digest changed. Upload paused.');
          }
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
          if (receipt.digest !== digest) {
            throw new Error('Cloud acknowledged a different world archive digest.');
          }
          // The old cloud world may have acknowledged and filtered readings for
          // newly added IDs. Remember the refresh even if the socket drops now.
          const {store} = this.#options;
          const current = store.transaction(() => {
            store.acknowledgeWorldCommit(commit.id);
            if (store.home(commit.homeId)?.worldRevision !== commit.worldRevision) return false;
            store.setWorldDigest(commit.homeId, receipt.digest);
            store.markWorldSnapshotPending(commit.homeId, commit.worldRevision);
            return true;
          });
          if (current && this.#options.cloud.connected) this.#options.cloud.emit('resync-required', commit.homeId);
          await rm(commit.archivePath, {force: true});
        }
      }
    } finally {
      this.#flushing = false;
    }
  }

  async #materializeFrames(
    captureId: string,
    frames: readonly CompletedCaptureFrame[],
    directory: string,
    registered: (pose: readonly number[]) => readonly number[],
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
              transform: registered(finiteArray(
                metadata.pose_transform_column_major,
                16,
                'pose_transform_column_major',
              )),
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
      const transform = registered(finiteArray(
        metadata.pose_transform_column_major,
        16,
        'pose_transform_column_major',
      ));
      const cameraIntrinsics = depthCameraIntrinsics(
        finiteArray(metadata.intrinsics_column_major, 9, 'intrinsics_column_major'),
        metadata.depth_uv_to_rgb_pixels,
        rgbWidth,
        rgbHeight,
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
      const width = positiveInteger(frame.depthWidth, 'depth_width');
      const height = positiveInteger(frame.depthHeight, 'depth_height');
      const samples = frame.depthMeters;
      if (!(samples instanceof Float32Array)) {
        throw new Error('Fallback depth samples must be a Float32Array.');
      }
      if (samples.length !== width * height) {
        throw new Error('Fallback depth sample count does not match its dimensions.');
      }
      // The fallback owns each Float32Array until the awaited write completes.
      // Only a big-endian host needs a copy to convert to the native file format.
      const view = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
      const depthBytes = endianness() === 'LE' ? view : Buffer.from(view).swap32();
      const depthPath = resolve(
        directory,
        `${String(frame.frameSequence).padStart(8, '0')}-${frame.frameId}.depth`,
      );
      await writeFile(depthPath, depthBytes, {mode: 0o600});
      records.push(frameRecord({
        timestamp: frame.timestampNs,
        confidence: frame.poseConfidence,
        depthWidth: width,
        depthHeight: height,
        depthStride: width * Float32Array.BYTES_PER_ELEMENT,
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
    try {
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
      const content = await readArchive(temporary);
      const digest = createHash('sha256').update(content).digest('hex');
      if (!/^[a-f0-9]{64}$/u.test(digest)) {
        throw new Error('Reconstructed world archive could not be checksummed.');
      }
      await rm(archive, {force: true});
      await rename(temporary, archive);
      return {path: archive, content, digest};
    } finally {
      await rm(temporary, {force: true});
    }
  }
}

async function readArchive(path: string, expected?: number): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.size < 1 || info.size > 64 * 1024 * 1024 ||
      (expected !== undefined && info.size !== expected)) {
    throw new Error('World archive size is invalid or changed.');
  }
  // Read at most one byte past the verified length. A concurrent writer must
  // not turn a bounded outbox entry into an unbounded read or a partial upload.
  const file = await open(path, 'r');
  try {
    const content = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < content.length) {
      const {bytesRead} = await file.read(content, offset, content.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new Error('World archive size changed while reading.');
    return content.subarray(0, offset);
  } finally {
    await file.close();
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

function captureReceiptKey(homeId: string, captureId: string): string {
  return `capture-finish:${JSON.stringify([homeId, captureId])}`;
}

function reconstructionResult(native: NativeResult, cloudSync: ReconstructionResult['cloudSync']): ReconstructionResult {
  return {decision: native.decision, worldRevision: native.world_revision,
    qualifiedFrames: native.qualified_frames, voxelCount: native.voxel_count,
    previewRevision: native.preview_revision, reasons: native.reasons,
    previewPoints: native.preview_points, cloudSync};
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

function depthCameraIntrinsics(
  intrinsics: readonly number[],
  mapping: unknown,
  rgbWidth: number,
  rgbHeight: number,
): readonly number[] {
  if (mapping === undefined) return intrinsics;
  // ARCore records RGB pixels for depth UV corners (0,0), (1,0), (1,1), (0,1).
  const [x0 = NaN, y0 = NaN, x1 = NaN, y1 = NaN,
    x2 = NaN, y2 = NaN, x3 = NaN, y3 = NaN] =
    finiteArray(mapping, 8, 'depth_uv_to_rgb_pixels');
  if (x1 <= x0 || y3 <= y0 ||
      Math.abs(y1 - y0) > 0.01 || Math.abs(x2 - x1) > 0.01 ||
      Math.abs(y2 - y3) > 0.01 || Math.abs(x3 - x0) > 0.01) {
    throw new Error('Depth-to-RGB calibration must describe an axis-aligned crop.');
  }
  const scaleX = rgbWidth / (x1 - x0);
  const scaleY = rgbHeight / (y3 - y0);
  const result = [...intrinsics];
  // Native capture loading subsequently scales RGB-sized intrinsics to depth pixels.
  result[0] = finiteNumber(intrinsics[0], 'focal_x') * scaleX;
  result[4] = finiteNumber(intrinsics[4], 'focal_y') * scaleY;
  result[6] = (finiteNumber(intrinsics[6], 'principal_x') - x0) * scaleX;
  result[7] = (finiteNumber(intrinsics[7], 'principal_y') - y0) * scaleY;
  return result;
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
