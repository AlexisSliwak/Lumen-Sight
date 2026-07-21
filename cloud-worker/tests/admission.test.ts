import assert from 'node:assert/strict';
import test from 'node:test';
import {AdmissionError, WorkerAdmission} from '../admission.js';

test('worker admission bounds concurrent inference and releases exactly once', () => {
  const admission = new WorkerAdmission(1, 10);
  const release = admission.acquire();
  assert.throws(
    () => admission.acquire(),
    (error: unknown) =>
      error instanceof AdmissionError &&
      error.status === 503 &&
      error.code === 'worker_busy',
  );
  release();
  release();
  const next = admission.acquire();
  next();
});

test('authorized edge rate limiting is deterministic and windowed', () => {
  let now = 100;
  const admission = new WorkerAdmission(2, 2, () => now);
  admission.chargeAuthorizedEdge('edge-a');
  admission.chargeAuthorizedEdge('edge-a');
  assert.throws(
    () => admission.chargeAuthorizedEdge('edge-a'),
    (error: unknown) =>
      error instanceof AdmissionError &&
      error.status === 429 &&
      error.code === 'rate_limited',
  );
  admission.chargeAuthorizedEdge('edge-b');
  now += 60_000;
  admission.chargeAuthorizedEdge('edge-a');
});
