import type {UpdateService, UpdateState} from './update-service.js';

export type ScheduleInterval = (
  callback: () => void,
  milliseconds: number,
) => NodeJS.Timeout;

export class UpdatePoller {
  readonly #updates: Pick<UpdateService, 'check'>;
  readonly #onState: (state: UpdateState) => void;
  readonly #intervalMilliseconds: number;
  readonly #scheduleInterval: ScheduleInterval;
  readonly #clearInterval: (timer: NodeJS.Timeout) => void;
  #timer: NodeJS.Timeout | undefined;
  #checking = false;
  #paused = false;
  #stopped = true;
  #lastSignature?: string;

  constructor(options: {
    updates: Pick<UpdateService, 'check'>;
    onState: (state: UpdateState) => void;
    intervalMilliseconds?: number;
    scheduleInterval?: ScheduleInterval;
    clearInterval?: (timer: NodeJS.Timeout) => void;
  }) {
    this.#updates = options.updates;
    this.#onState = options.onState;
    this.#intervalMilliseconds = options.intervalMilliseconds ?? 60_000;
    this.#scheduleInterval = options.scheduleInterval ?? setInterval;
    this.#clearInterval = options.clearInterval ?? clearInterval;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    void this.checkNow();
    this.#timer = this.#scheduleInterval(() => {
      void this.checkNow();
    }, this.#intervalMilliseconds);
  }

  setPaused(paused: boolean): void {
    this.#paused = paused;
  }

  async checkNow(): Promise<void> {
    if (this.#stopped || this.#paused || this.#checking) return;
    this.#checking = true;
    try {
      const state = await this.#updates.check();
      if (this.#stopped || this.#paused) return;
      const signature = JSON.stringify(state);
      if (signature !== this.#lastSignature) {
        this.#lastSignature = signature;
        this.#onState(state);
      }
    } finally {
      this.#checking = false;
    }
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) {
      this.#clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}
