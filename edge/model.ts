import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {
  DEPTH_ANYTHING_V2_SMALL_BYTES,
  verifyDepthAnythingArtifact,
} from './services/depth-anything.js';
import {verifyModel} from './services/inference.js';

interface ModelRecord {
  readonly id: string;
  readonly file: string | null;
  readonly sha256: string | null;
  readonly byte_size?: number;
}

interface ModelManifest {
  readonly models: readonly ModelRecord[];
}

export const PINNED_RTMO_MODEL_ID = 'rtmo-s-body7-640';
export const PINNED_DEPTH_ANYTHING_MODEL_ID = 'depth-anything-v2-small';

async function loadManifest(manifestPath: string): Promise<ModelManifest> {
  return JSON.parse(
    await readFile(resolve(manifestPath), 'utf8'),
  ) as ModelManifest;
}

export async function verifyPinnedRtmo(
  modelPath: string,
  manifestPath: string,
): Promise<string> {
  const manifest = await loadManifest(manifestPath);
  const record = manifest.models.find((model) => model.id === PINNED_RTMO_MODEL_ID);
  if (!record?.sha256 || !/^[a-f0-9]{64}$/iu.test(record.sha256)) {
    throw new Error(`Model manifest has no pinned SHA-256 for ${PINNED_RTMO_MODEL_ID}.`);
  }
  return await verifyModel(resolve(modelPath), record.sha256);
}

export async function verifyPinnedDepthAnything(
  modelPath: string,
  manifestPath: string,
): Promise<string> {
  const manifest = await loadManifest(manifestPath);
  const record = manifest.models.find(
    (model) => model.id === PINNED_DEPTH_ANYTHING_MODEL_ID,
  );
  if (!record?.sha256 || !/^[a-f0-9]{64}$/iu.test(record.sha256)) {
    throw new Error(
      `Model manifest has no pinned SHA-256 for ${PINNED_DEPTH_ANYTHING_MODEL_ID}.`,
    );
  }
  if (record.byte_size !== DEPTH_ANYTHING_V2_SMALL_BYTES) {
    throw new Error(
      `Model manifest has no pinned byte size for ${PINNED_DEPTH_ANYTHING_MODEL_ID}.`,
    );
  }
  return await verifyDepthAnythingArtifact(
    resolve(modelPath),
    record.sha256,
    record.byte_size,
  );
}
