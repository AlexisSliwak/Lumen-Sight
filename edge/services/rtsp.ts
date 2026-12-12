import {spawn, type ChildProcess} from 'node:child_process';
import type {Writable} from 'node:stream';
import type {RawVideoFrame} from '../types.js';
import {
  CameraAuthenticationError,
  isCameraAuthenticationDiagnostic,
} from './camera-errors.js';

export interface DecoderOptions {
  readonly ffmpegPath?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly transport?: 'tcp' | 'udp';
  readonly queueCapacity?: number;
}

export interface DecoderDiagnostic {
  readonly cameraId: string;
  readonly message: string;
}

export class FfmpegDecoder {
  readonly #cameraId: string;
  readonly #url: string;
  readonly #options: Required<DecoderOptions>;
  readonly #diagnostic: ((event: DecoderDiagnostic) => void) | undefined;
  #process: ChildProcess | undefined;

  constructor(
    cameraId: string,
    url: string,
    options: DecoderOptions = {},
    diagnostic?: (event: DecoderDiagnostic) => void,
  ) {
    const parsed = new URL(url);
    if (!['rtsp:', 'rtsps:'].includes(parsed.protocol)) {
      throw new Error('Camera stream URL must use RTSP or RTSPS.');
    }
    this.#cameraId = cameraId;
    this.#url = url;
    this.#options = {
      ffmpegPath: options.ffmpegPath ?? 'ffmpeg',
      width: options.width ?? 640,
      height: options.height ?? 640,
      fps: options.fps ?? 5,
      transport: options.transport ?? 'tcp',
      queueCapacity: options.queueCapacity ?? 3,
    };
    this.#diagnostic = diagnostic;
  }

  async *frames(signal?: AbortSignal): AsyncGenerator<RawVideoFrame> {
    signal?.throwIfAborted();
    if (this.#process) throw new Error('Decoder is already running.');
    const queue: Array<{readonly rgb: Buffer; readonly capturedAtMonotonicNs: bigint}> = [];
    const waiting: Array<() => void> = [];
    const frameBytes = this.#options.width * this.#options.height * 3;
    let buffered: Buffer = Buffer.allocUnsafe(frameBytes);
    let bufferedBytes = 0;
    let ended = false;
    let failure: Error | undefined;
    let authenticationFailure = false;
    let sequence = 0;

    const input = privateFfmpegInput(this.#url, this.#options.transport);
    const child = spawn(this.#options.ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'warning',
      '-protocol_whitelist', 'file,pipe,crypto,data,http,https,tcp,tls,udp,rtp,rtsp',
      '-f', 'concat',
      '-safe', '0',
      '-i', 'pipe:3',
      '-an',
      '-vf', `fps=${this.#options.fps},scale=${this.#options.width}:${this.#options.height}:force_original_aspect_ratio=decrease,format=rgb24,pad=${this.#options.width}:${this.#options.height}:(ow-iw)/2:(oh-ih)/2`,
      '-pix_fmt', 'rgb24',
      '-f', 'rawvideo',
      'pipe:1',
    ], {stdio: ['ignore', 'pipe', 'pipe', 'pipe']});
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (!stdout || !stderr || !child.stdio[3]) {
      child.kill('SIGTERM');
      throw new Error('FFmpeg did not create the required private pipes.');
    }
    const descriptor = child.stdio[3] as Writable;
    this.#process = child;

    const wake = (): void => {
      for (const callback of waiting.splice(0)) callback();
    };
    const abort = (): void => {
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', abort, {once: true});
    stdout.on('data', (chunk: Buffer) => {
      let offset = 0;
      while (offset < chunk.length) {
        const length = Math.min(frameBytes - bufferedBytes, chunk.length - offset);
        chunk.copy(buffered, bufferedBytes, offset, offset + length);
        offset += length;
        bufferedBytes += length;
        if (bufferedBytes === frameBytes) {
          const dropped = queue.length >= this.#options.queueCapacity ? queue.shift() : undefined;
          queue.push({rgb: buffered, capturedAtMonotonicNs: process.hrtime.bigint()});
          // Completed frames own their bytes while consumers await inference.
          buffered = dropped?.rgb ?? Buffer.allocUnsafe(frameBytes);
          bufferedBytes = 0;
        }
      }
      wake();
    });
    stderr.setEncoding('utf8');
    stderr.on('data', (chunk: string) => {
      if (isCameraAuthenticationDiagnostic(chunk)) {
        authenticationFailure = true;
      }
      const clean = sanitizeFfmpegDiagnostic(chunk.trim(), this.#url);
      if (clean) this.#diagnostic?.({cameraId: this.#cameraId, message: clean});
    });
    child.on('error', (error) => {
      failure ??= error;
      ended = true;
      wake();
    });
    descriptor.on('error', () => {
      // A missing/rejecting decoder can close fd3 before consuming its private
      // input. Contain the stream error without exposing that input in a log.
      failure ??= new Error('FFmpeg private input pipe failed.');
      ended = true;
      child.kill('SIGTERM');
      wake();
    });
    child.on('close', (code) => {
      if (!signal?.aborted && code !== 0 && !failure) {
        failure = authenticationFailure
          ? new CameraAuthenticationError('Camera stream authentication failed.')
          : new Error(`FFmpeg decoder exited with code ${code ?? 'unknown'}.`);
      }
      ended = true;
      wake();
    });
    descriptor.end(input);

    try {
      while (!ended || queue.length > 0) {
        if (signal?.aborted) break;
        const frame = queue.shift();
        if (!frame) {
          await new Promise<void>((resolve) => waiting.push(resolve));
          continue;
        }
        yield {
          cameraId: this.#cameraId,
          sequence: sequence++,
          capturedAtMonotonicNs: frame.capturedAtMonotonicNs,
          width: this.#options.width,
          height: this.#options.height,
          rgb: frame.rgb,
        };
      }
      if (failure) throw failure;
    } finally {
      signal?.removeEventListener('abort', abort);
      if (!child.killed) child.kill('SIGTERM');
      this.#process = undefined;
    }
  }

  stop(): void {
    this.#process?.kill('SIGTERM');
  }
}

export function privateFfmpegInput(
  address: string,
  transport: 'tcp' | 'udp',
): string {
  const escaped = address
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "'\\''")
    .replaceAll('\r', '')
    .replaceAll('\n', '');
  return [
    'ffconcat version 1.0',
    `file '${escaped}'`,
    `option rtsp_transport ${transport}`,
    '',
  ].join('\n');
}

export function sanitizeFfmpegDiagnostic(
  message: string,
  address: string,
): string {
  let clean = message.replaceAll(address, '[camera-stream]');
  try {
    const parsed = new URL(address);
    if (parsed.username) clean = clean.replaceAll(decodeURIComponent(parsed.username), '[username]');
    if (parsed.password) clean = clean.replaceAll(decodeURIComponent(parsed.password), '[password]');
  } catch {
    // The URL was validated by the constructor; this is defensive redaction only.
  }
  return clean;
}
