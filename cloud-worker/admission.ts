export class AdmissionError extends Error {
  constructor(
    readonly status: 429 | 503,
    readonly code: 'rate_limited' | 'worker_busy',
    message: string,
  ) {
    super(message);
  }
}

interface RateWindow {
  startedAt: number;
  requests: number;
}

export class WorkerAdmission {
  readonly #maximumConcurrent: number;
  readonly #maximumRequestsPerEdgeMinute: number;
  readonly #now: () => number;
  readonly #rateWindows = new Map<string, RateWindow>();
  #active = 0;

  constructor(
    maximumConcurrent: number,
    maximumRequestsPerEdgeMinute: number,
    now: () => number = Date.now,
  ) {
    if (!Number.isSafeInteger(maximumConcurrent) || maximumConcurrent < 1) {
      throw new Error('Worker concurrency limit must be a positive integer.');
    }
    if (
      !Number.isSafeInteger(maximumRequestsPerEdgeMinute) ||
      maximumRequestsPerEdgeMinute < 1
    ) {
      throw new Error('Worker request rate must be a positive integer.');
    }
    this.#maximumConcurrent = maximumConcurrent;
    this.#maximumRequestsPerEdgeMinute = maximumRequestsPerEdgeMinute;
    this.#now = now;
  }

  acquire(): () => void {
    if (this.#active >= this.#maximumConcurrent) {
      throw new AdmissionError(
        503,
        'worker_busy',
        'Inference worker is at its concurrency limit.',
      );
    }
    this.#active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
    };
  }

  chargeAuthorizedEdge(edgeId: string): void {
    const now = this.#now();
    const current = this.#rateWindows.get(edgeId);
    const window =
      current && now - current.startedAt < 60_000
        ? current
        : {startedAt: now, requests: 0};
    if (window.requests >= this.#maximumRequestsPerEdgeMinute) {
      throw new AdmissionError(
        429,
        'rate_limited',
        'Inference request rate reached for this edge.',
      );
    }
    window.requests += 1;
    this.#rateWindows.set(edgeId, window);
    if (this.#rateWindows.size > 4096) this.#prune(now);
  }

  #prune(now: number): void {
    for (const [edgeId, window] of this.#rateWindows) {
      if (now - window.startedAt >= 60_000) this.#rateWindows.delete(edgeId);
    }
  }
}
