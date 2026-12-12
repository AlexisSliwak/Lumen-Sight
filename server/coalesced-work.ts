/** Durable state is authoritative; notifications only request another refresh. */
export class CoalescedWork {
  #dirty = false;
  #running: Promise<void> | undefined;

  constructor(private readonly work: () => Promise<void>) {}

  request(): void {
    this.#dirty = true;
    if (this.#running) return;
    this.#running = this.#drain().finally(() => {
      this.#running = undefined;
      if (this.#dirty) this.request();
    });
  }

  async #drain(): Promise<void> {
    while (this.#dirty) {
      this.#dirty = false;
      await this.work();
    }
  }

  async settled(): Promise<void> {
    while (this.#running) await this.#running;
  }
}
