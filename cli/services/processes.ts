import {spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';
import fs from 'node:fs';
import {stat} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import {dirname, extname, isAbsolute, relative, resolve} from 'node:path';
import type {AddressInfo} from 'node:net';
import {once} from 'node:events';

export interface BrowserInvocation {
  readonly command: string;
  readonly args: readonly string[];
}

export function browserInvocation(
  url: string,
  platform = process.platform,
): BrowserInvocation {
  if (platform === 'win32') {
    return {
      command: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', url],
    };
  }
  if (platform === 'darwin') {
    return {command: 'open', args: [url]};
  }
  return {command: 'xdg-open', args: [url]};
}

export function openBrowser(
  url: string,
  platform = process.platform,
  spawnProcess: typeof spawn = spawn,
): void {
  const invocation = browserInvocation(url, platform);
  const child = spawnProcess(invocation.command, invocation.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.once('error', () => undefined);
  child.unref();
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export class GuideServer {
  readonly #root: string;
  readonly #preferredPort: number;
  readonly #openBrowser: (url: string) => void;
  #lifecycle: Promise<void> = Promise.resolve();
  #server: Server | undefined;
  #url: string | undefined;

  constructor(
    root: string,
    options: {
      preferredPort?: number;
      openBrowser?: (url: string) => void;
    } = {},
  ) {
    this.#root = resolve(root);
    this.#preferredPort = options.preferredPort ?? 4173;
    this.#openBrowser = options.openBrowser ?? openBrowser;
  }

  get running(): boolean {
    return this.#server?.listening ?? false;
  }

  get url(): string | undefined {
    return this.#url;
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#lifecycle.then(operation);
    this.#lifecycle = result.then(() => undefined, () => undefined);
    return result;
  }

  start(shouldOpen = true): Promise<string> {
    return this.#enqueue(() => this.#start(shouldOpen));
  }

  async #start(shouldOpen: boolean): Promise<string> {
    if (this.#url && this.running) {
      if (shouldOpen) this.#openBrowser(this.#url);
      return this.#url;
    }
    const index = resolve(this.#root, 'index.html');
    const metadata = await stat(index);
    if (!metadata.isFile()) {
      throw new Error(`Packaged guide is missing index.html at ${this.#root}.`);
    }

    const server = createServer((request, response) => {
      let requestedPath: string;
      try {
        const parsed = new URL(request.url ?? '/', 'http://127.0.0.1');
        requestedPath = decodeURIComponent(parsed.pathname);
      } catch {
        response.writeHead(400).end('Bad request');
        return;
      }
      if (requestedPath === '/') requestedPath = '/index.html';
      const filePath = resolve(this.#root, `.${requestedPath}`);
      const fromRoot = relative(this.#root, filePath);
      if (
        fromRoot === '' ||
        fromRoot === '..' ||
        fromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
        isAbsolute(fromRoot)
      ) {
        response.writeHead(403).end('Forbidden');
        return;
      }
      void stat(filePath)
        .then((file) => {
          if (!file.isFile()) throw new Error('Not a regular file');
          response.setHeader('Cache-Control', 'no-cache');
          response.setHeader('Content-Type',
              MIME_TYPES[extname(filePath).toLowerCase()] ??
              'application/octet-stream');
          response.setHeader('X-Content-Type-Options', 'nosniff');
          if (request.method === 'HEAD') {
            response.end();
            return;
          }
          const source = fs.createReadStream(filePath);
          source.once('error', () => {
            if (response.headersSent) {
              response.destroy();
            } else {
              response.writeHead(500).end('Unable to read guide');
            }
          });
          response.once('close', () => source.destroy());
          source.pipe(response);
        })
        .catch(() => response.writeHead(404).end('Not found'));
    });
    this.#server = server;

    let attemptedFallback = false;
    await new Promise<void>((resolveListen, rejectListen) => {
      const listen = (port: number) => server.listen(port, '127.0.0.1');
      const onListening = () => {
        cleanup();
        resolveListen();
      };
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE' && !attemptedFallback) {
          attemptedFallback = true;
          listen(0);
          return;
        }
        cleanup();
        rejectListen(error);
      };
      const cleanup = () => {
        server.off('listening', onListening);
        server.off('error', onError);
      };
      server.on('listening', onListening);
      server.on('error', onError);
      listen(this.#preferredPort);
    });

    const address = server.address() as AddressInfo;
    this.#url = `http://127.0.0.1:${address.port}`;
    if (shouldOpen) this.#openBrowser(this.#url);
    return this.#url;
  }

  reopen(): void {
    if (!this.#url || !this.running) {
      throw new Error('The guide is not running.');
    }
    this.#openBrowser(this.#url);
  }

  stop(): Promise<void> {
    return this.#enqueue(() => this.#stop());
  }

  async #stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    this.#url = undefined;
    if (!server?.listening) return;
    server.close();
    await once(server, 'close');
  }
}

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

function editorStartupFailure(
  code: number | null,
  signal: NodeJS.Signals | null,
): Error {
  if (signal) {
    return new Error(`Native editor closed during startup (signal ${signal}).`);
  }
  if (process.platform === 'win32' && code !== null) {
    const unsignedCode = code >>> 0;
    const hexCode = `0x${unsignedCode.toString(16).toUpperCase().padStart(8, '0')}`;
    if (unsignedCode === 0xc0000135) {
      return new Error(
        `Native editor could not load a required runtime library (Windows loader ${hexCode}). Rebuild or reinstall Lumen.`,
      );
    }
    if (unsignedCode === 0xc0000139) {
      return new Error(
        `Native editor loaded an incompatible runtime library (Windows loader ${hexCode}). Rebuild or reinstall Lumen.`,
      );
    }
    return new Error(
      `Native editor closed during startup (Windows exit ${hexCode}).`,
    );
  }
  return new Error(
    `Native editor closed during startup (exit code ${code ?? 'unknown'}).`,
  );
}

export class ApplicationProcesses {
  readonly guide: GuideServer;
  readonly #editorPath: string;
  readonly #spawnProcess: SpawnProcess;
  readonly #editorStartupGraceMilliseconds: number;
  readonly #children = new Set<ChildProcess>();

  constructor(options: {
    guide: GuideServer;
    editorPath: string;
    spawnProcess?: SpawnProcess;
    editorStartupGraceMilliseconds?: number;
  }) {
    this.guide = options.guide;
    this.#editorPath = options.editorPath;
    this.#spawnProcess = options.spawnProcess ?? spawn;
    this.#editorStartupGraceMilliseconds =
      options.editorStartupGraceMilliseconds ?? 750;
  }

  get editorOpen() { return this.#children.size !== 0; }

  launchEditor(args: readonly string[] = []): Promise<void> {
    return new Promise((resolveLaunch, rejectLaunch) => {
      const child = this.#spawnProcess(this.#editorPath, args, {
        cwd: dirname(this.#editorPath),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      let startupTimer: NodeJS.Timeout | undefined;
      let startupSettled = false;
      const clearStartupTimer = () => {
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimer = undefined;
        }
      };
      const onError = (error: Error) => {
        if (startupSettled) return;
        clearStartupTimer();
        child.off('spawn', onSpawn);
        child.off('exit', onExit);
        rejectLaunch(error);
      };
      const onExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ) => {
        this.#children.delete(child);
        if (startupSettled) return;
        clearStartupTimer();
        child.off('error', onError);
        rejectLaunch(editorStartupFailure(code, signal));
      };
      const onSpawn = () => {
        this.#children.add(child);
        startupTimer = setTimeout(() => {
          startupTimer = undefined;
          if (child.exitCode !== null || child.signalCode !== null) return;
          startupSettled = true;
          child.unref();
          resolveLaunch();
        }, this.#editorStartupGraceMilliseconds);
      };
      child.once('error', onError);
      child.once('exit', onExit);
      child.once('spawn', onSpawn);
    });
  }

  async stopAll(): Promise<void> {
    await this.guide.stop();
    for (const child of this.#children) {
      if (child.exitCode === null && !child.killed) {
        child.kill();
      }
    }
    this.#children.clear();
  }
}
