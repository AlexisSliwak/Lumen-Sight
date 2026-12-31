/** Bounds retained work while preserving the order of accepted socket updates. */
export class SocketWorkQueue {
  #tail: Promise<void> = Promise.resolve();
  #waiting: {group: object; size: number} | undefined;
  #pending = 0;
  #stopped = false;

  constructor(
    private readonly onOverload: () => void,
    private readonly onFailure: () => void,
    private readonly maximumPending = 64,
  ) {}

  // Adjacent updates to the same mutable group share one callback until it
  // starts. Each update still occupies a slot through the end of the work.
  enqueue(work: () => Promise<void>, group?: object): void {
    if (this.#stopped) return;
    if (this.#pending >= this.maximumPending) {
      this.stop();
      this.onOverload();
      return;
    }
    this.#pending += 1;
    if (group && this.#waiting?.group === group) {
      this.#waiting.size += 1;
      return;
    }
    const waiting = group && {group, size: 1};
    this.#waiting = waiting;
    this.#tail = this.#tail.then(async () => {
      if (this.#waiting === waiting) this.#waiting = undefined;
      if (!this.#stopped) await work();
    }).catch(() => {
      if (!this.#stopped) this.onFailure();
    }).finally(() => {
      this.#pending -= waiting?.size ?? 1;
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#waiting = undefined;
  }
}
