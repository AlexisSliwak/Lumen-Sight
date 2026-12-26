/** Bounds retained work while preserving the order of accepted socket updates. */
export class SocketWorkQueue {
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #stopped = false;

  constructor(
    private readonly onOverload: () => void,
    private readonly onFailure: () => void,
    private readonly maximumPending = 64,
  ) {}

  enqueue(work: () => Promise<void>): void {
    if (this.#stopped) return;
    if (this.#pending >= this.maximumPending) {
      this.stop();
      this.onOverload();
      return;
    }
    this.#pending += 1;
    this.#tail = this.#tail.then(async () => {
      if (!this.#stopped) await work();
    }).catch(() => {
      if (!this.#stopped) this.onFailure();
    }).finally(() => {
      this.#pending -= 1;
    });
  }

  stop(): void {
    this.#stopped = true;
  }
}
