import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {DEPTH_ANYTHING_V2_SMALL_BYTES} from './services/depth-anything.js';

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

export async function readPinnedModelSha256(
  manifestPath: string,
  modelId: typeof PINNED_RTMO_MODEL_ID | typeof PINNED_DEPTH_ANYTHING_MODEL_ID,
): Promise<string> {
  const manifest = await loadManifest(manifestPath);
  const record = manifest.models.find((model) => model.id === modelId);
  if (typeof record?.sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(record.sha256)) {
    throw new Error(`Model manifest has no pinned SHA-256 for ${modelId}.`);
  }
  if (modelId === PINNED_DEPTH_ANYTHING_MODEL_ID && record.byte_size !== DEPTH_ANYTHING_V2_SMALL_BYTES) {
    throw new Error(`Model manifest has no pinned byte size for ${modelId}.`);
  }
  return record.sha256;
}
