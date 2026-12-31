import type {InferenceSession, Tensor} from 'onnxruntime-node';

// The edge and the cloud worker build from separate TypeScript roots. Keep
// edge/services/onnx-providers.ts and cloud-worker/onnx-providers.ts identical.

export type ExecutionProvider = 'dml' | 'cuda' | 'coreml' | 'cpu';

const providerNames: Readonly<Record<string, ExecutionProvider>> = {
  directml: 'dml', dml: 'dml', cuda: 'cuda', coreml: 'coreml', cpu: 'cpu',
};
const defaultOrder = ['directml', 'cuda', 'coreml', 'cpu'];
// A lost GPU fails every later frame. Isolated failures keep the fast session.
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Usable providers for this platform, fastest first. The CPU always remains
 * last so that a missing GPU or driver cannot stop inference.
 */
export function executionProviderOrder(
  preferred: readonly string[] = defaultOrder,
  override: string | undefined = process.env.LUMEN_ONNX_EXECUTION_PROVIDERS,
  platform: NodeJS.Platform = process.platform,
): readonly ExecutionProvider[] {
  const requested = override?.trim() ? override.split(',') : preferred;
  const order: ExecutionProvider[] = [];
  for (const entry of requested) {
    const name = entry.trim().toLowerCase();
    const provider = Object.hasOwn(providerNames, name) ? providerNames[name] : undefined;
    if (!provider) throw new Error(`Unknown ONNX execution provider: ${name || '(empty)'}.`);
    const supported = provider === 'dml' ? platform === 'win32'
      : provider === 'coreml' ? platform === 'darwin'
        : provider === 'cuda' ? platform === 'win32' || platform === 'linux' : false;
    if (supported && !order.includes(provider)) order.push(provider);
    // Anything listed after the CPU would never be reached.
    if (provider === 'cpu') break;
  }
  return [...order, 'cpu'];
}

type Feeds = Readonly<Record<string, Tensor>>;
type SessionOptions = Omit<InferenceSession.SessionOptions, 'executionProviders'>;
type RuntimeSession = Pick<InferenceSession, 'inputNames' | 'release' | 'run'>;

export interface OnnxRuntime {
  readonly InferenceSession: {
    create(path: string, options: InferenceSession.SessionOptions): Promise<RuntimeSession>;
  };
}

function report(message: string): void {
  process.stderr.write(`[onnx] ${message}\n`);
}

/** One verified model on the fastest working provider, with a CPU fallback. */
export class OnnxSession {
  readonly #openCpu: () => Promise<RuntimeSession>;
  #session: RuntimeSession;
  #provider: ExecutionProvider;
  #failures = 0;
  #fallback: Promise<void> | undefined;

  private constructor(
    session: RuntimeSession, provider: ExecutionProvider, openCpu: () => Promise<RuntimeSession>,
  ) {
    this.#session = session;
    this.#provider = provider;
    this.#openCpu = openCpu;
  }

  static async create(
    runtime: OnnxRuntime,
    modelPath: string,
    options: SessionOptions,
    providers: readonly ExecutionProvider[] = executionProviderOrder(),
  ): Promise<OnnxSession> {
    const open = (provider: ExecutionProvider) => runtime.InferenceSession.create(modelPath, {
      ...options,
      executionProviders: [provider],
      // DirectML requires sequential execution without memory patterns.
      ...(provider === 'dml' ? {enableMemPattern: false, executionMode: 'sequential' as const} : {}),
    });
    const openCpu = () => open('cpu');
    for (const provider of providers) {
      if (provider === 'cpu') break;
      try {
        return new OnnxSession(await open(provider), provider, openCpu);
      } catch {
        report(`The ${provider} provider is unavailable. Trying the next provider.`);
      }
    }
    return new OnnxSession(await openCpu(), 'cpu', openCpu);
  }

  get provider(): ExecutionProvider {
    return this.#provider;
  }

  get inputNames(): readonly string[] {
    return this.#session.inputNames;
  }

  async run(feeds: Feeds): Promise<Awaited<ReturnType<RuntimeSession['run']>>> {
    const session = this.#session;
    try {
      const outputs = await session.run(feeds);
      if (session === this.#session) this.#failures = 0;
      return outputs;
    } catch (error) {
      if (session === this.#session) {
        this.#failures += 1;
        if (this.#provider === 'cpu' || this.#failures < MAX_CONSECUTIVE_FAILURES) throw error;
        await this.#useCpu();
      }
      return this.#session.run(feeds);
    }
  }

  /**
   * GPU providers compile the graph on their first run, which blocks this
   * process for seconds. Do that at startup and reject a session that cannot run.
   */
  async warmUp(feeds: Feeds): Promise<void> {
    if (this.#provider === 'cpu') return;
    try {
      await this.#session.run(feeds);
    } catch {
      await this.#useCpu();
    }
  }

  async release(): Promise<void> {
    await this.#session.release();
  }

  #useCpu(): Promise<void> {
    this.#fallback ??= (async () => {
      const failed = this.#session;
      report(`The ${this.#provider} provider stopped working. Continuing on the CPU.`);
      this.#session = await this.#openCpu();
      this.#provider = 'cpu';
      this.#failures = 0;
      await failed.release().catch(() => undefined);
    })().finally(() => { this.#fallback = undefined; });
    return this.#fallback;
  }
}
