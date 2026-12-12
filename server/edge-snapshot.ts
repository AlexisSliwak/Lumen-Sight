import {createHash} from 'node:crypto';
import {EdgeEnvelope} from '../shared/generated/lumen_v2.js';

export const EDGE_MESSAGE_BYTES = 64 * 1024;
export const SNAPSHOT_CHUNK_BYTES = 48 * 1024;
export const SNAPSHOT_LIMIT_BYTES = 8 * 1024 * 1024;
export const SNAPSHOT_TIMEOUT_MS = 30_000;

interface Transfer {
  readonly digest: string;
  readonly sequence: number;
  readonly count: number;
  readonly parts: Uint8Array[];
  readonly timer: NodeJS.Timeout;
}

/** One ordered, bounded transfer per authenticated socket. No state is published here. */
export class EdgeSnapshotAssembler {
  #transfer: Transfer | undefined;

  constructor(
    private readonly homeId: string,
    private readonly edgeId: string,
    private readonly onTimeout: () => void,
  ) {}

  clear(): void {
    if (this.#transfer) clearTimeout(this.#transfer.timer);
    this.#transfer = undefined;
  }

  accept(envelope: EdgeEnvelope): EdgeEnvelope | undefined {
    if (envelope.payload?.$case !== 'snapshotChunk') return envelope;
    const {index, count, data, contentSha256} = envelope.payload.value;
    const last = index === count - 1;
    if (envelope.homeId !== this.homeId || envelope.edgeId !== this.edgeId ||
        !Number.isSafeInteger(envelope.sequence) || envelope.sequence < 0 ||
        count < 2 || count > Math.ceil(SNAPSHOT_LIMIT_BYTES / SNAPSHOT_CHUNK_BYTES) ||
        index >= count || !/^[a-f0-9]{64}$/u.test(contentSha256) ||
        !data.length || data.length > SNAPSHOT_CHUNK_BYTES ||
        (!last && data.length !== SNAPSHOT_CHUNK_BYTES) ||
        index * SNAPSHOT_CHUNK_BYTES + data.length > SNAPSHOT_LIMIT_BYTES) {
      this.clear();
      throw new Error('Invalid snapshot chunk.');
    }

    if (index === 0) {
      this.clear();
      const timer = setTimeout(() => {
        this.clear();
        this.onTimeout();
      }, SNAPSHOT_TIMEOUT_MS);
      timer.unref();
      this.#transfer = {digest: contentSha256, sequence: envelope.sequence, count, parts: [], timer};
    }
    const transfer = this.#transfer;
    if (!transfer || transfer.sequence !== envelope.sequence || transfer.count !== count ||
        transfer.digest !== contentSha256 || transfer.parts.length !== index) {
      this.clear();
      throw new Error('Snapshot chunks arrived out of order.');
    }
    transfer.parts.push(data);
    if (!last) return undefined;

    this.clear();
    const bytes = Buffer.concat(transfer.parts);
    if (createHash('sha256').update(bytes).digest('hex') !== transfer.digest) {
      throw new Error('Snapshot checksum mismatch.');
    }
    const complete = EdgeEnvelope.decode(bytes);
    if (complete.payload?.$case !== 'runtimeSnapshot' || complete.homeId !== this.homeId ||
        complete.edgeId !== this.edgeId || complete.sequence !== transfer.sequence) {
      throw new Error('Reassembled snapshot metadata is inconsistent.');
    }
    return complete;
  }
}
