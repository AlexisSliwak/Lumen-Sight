/** Reuses large model inputs. Released buffers never retain camera pixels. */
export class InputPool {
  readonly #length: number;
  readonly #maxIdle: number;
  readonly #idle: Float32Array[] = [];
  #trimPending = false;

  constructor(length: number, maxIdle = 2) {
    this.#length = length;
    this.#maxIdle = Math.max(1, maxIdle);
  }

  acquire(): Float32Array {
    return this.#idle.pop() ?? new Float32Array(this.#length);
  }

  release(input: Float32Array): void {
    input.fill(0);
    // Keep at most maxIdle inputs per session. Overflow runs never wait for a slot.
    if (this.#idle.length >= this.#maxIdle) return;
    this.#idle.push(input);
    if (this.#trimPending) return;
    // One fixed sweep also releases surplus buffers while another camera stays busy.
    this.#trimPending = true;
    setTimeout(() => {
      this.#idle.length = 0;
      this.#trimPending = false;
    }, 30_000).unref();
  }
}
