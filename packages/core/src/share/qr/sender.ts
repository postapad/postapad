import { QrError } from "./errors";
import { blockFor, splitBlocks } from "./fountain";
import { crc32 } from "./hash";
import type { QrCompression } from "./compression";
import { FLAG_AGE, FLAG_DEFLATED, TRANSFER_ID_BYTES, frameToText, type QrFrame } from "./frame";
import {
  QR_DEFAULT_BLOCK_SIZE,
  QR_HARD_CAP_BYTES,
  QR_MAX_BLOCKS,
  QR_MAX_BLOCK_SIZE,
  QR_MIN_BLOCK_SIZE,
  QR_SOFT_CAP_BYTES,
} from "./limits";

export interface PackOptions {
  /** Provide to try deflate-raw; the compressed form is used only when it is smaller. */
  compression?: QrCompression | null;
  /** The data is an age-encrypted bundle (sets the flag; it does not encrypt). */
  age?: boolean;
}

/** Compresses (when it helps) and returns the payload that the frames carry plus its flags. */
export async function packPayload(
  data: Uint8Array,
  opts: PackOptions = {},
): Promise<{ payload: Uint8Array; flags: number }> {
  let payload = data;
  let flags = opts.age ? FLAG_AGE : 0;
  if (opts.compression && data.length > 0) {
    const packed = await opts.compression.deflateRaw(data);
    if (packed.length < data.length) {
      payload = packed;
      flags |= FLAG_DEFLATED;
    }
  }
  return { payload, flags };
}

export interface SenderOptions {
  flags?: number;
  /** 6 random bytes identifying this transfer; callers supply them from their CSPRNG. */
  transferId: Uint8Array;
  blockSize?: number;
}

/** Produces frames for one transfer: seq 0..k-1 are the source blocks, higher seq are fountain repair frames. */
export class QrSender {
  readonly k: number;
  readonly blockSize: number;
  readonly payloadLen: number;
  /** True when the payload is above the soft cap: the UI should warn about the scan time. */
  readonly overSoftCap: boolean;
  private readonly blocks: Uint8Array[];
  private readonly flags: number;
  private readonly transferId: Uint8Array;
  private readonly payloadCrc: number;

  constructor(payload: Uint8Array, opts: SenderOptions) {
    if (payload.length > QR_HARD_CAP_BYTES)
      throw new QrError("too-large", "payload exceeds the hard cap");
    if (opts.transferId.length !== TRANSFER_ID_BYTES)
      throw new QrError("argument", "transferId must be 6 bytes");
    this.blockSize = opts.blockSize ?? QR_DEFAULT_BLOCK_SIZE;
    if (
      !Number.isInteger(this.blockSize) ||
      this.blockSize < QR_MIN_BLOCK_SIZE ||
      this.blockSize > QR_MAX_BLOCK_SIZE
    ) {
      throw new QrError("argument", "block size out of range");
    }
    this.blocks = splitBlocks(payload, this.blockSize);
    this.k = this.blocks.length;
    if (this.k > QR_MAX_BLOCKS) throw new QrError("too-large", "too many blocks");
    this.payloadLen = payload.length;
    this.overSoftCap = payload.length > QR_SOFT_CAP_BYTES;
    this.flags = opts.flags ?? 0;
    this.transferId = opts.transferId.slice();
    this.payloadCrc = crc32(payload);
  }

  frame(seq: number): QrFrame {
    if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff)
      throw new QrError("argument", "seq out of range");
    return {
      flags: this.flags,
      transferId: this.transferId,
      k: this.k,
      seq,
      payloadLen: this.payloadLen,
      payloadCrc32: this.payloadCrc,
      block: blockFor(this.blocks, this.transferId, seq),
    };
  }

  /** Base45 text of frame `seq`, ready for a QR alphanumeric symbol. */
  text(seq: number): string {
    return frameToText(this.frame(seq));
  }
}
