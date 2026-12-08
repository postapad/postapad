// Frame wire format (big-endian), 30 bytes of overhead around the block:
//   "PQ"(2) ver(1) flags(1) transferId(6) k(2) seq(4) payloadLen(4) payloadCrc32(4) blockSize(2) block(blockSize) frameCrc32(4)
// frameCrc32 covers every byte before it. A frame is shown as Base45 text in QR alphanumeric mode.
import { base45Decode, base45Encode } from "./base45";
import { QrError } from "./errors";
import { crc32 } from "./hash";
import { QR_HARD_CAP_BYTES, QR_MAX_BLOCKS, QR_MAX_BLOCK_SIZE, QR_MIN_BLOCK_SIZE } from "./limits";

export const FRAME_VERSION = 1;
export const FRAME_HEADER_BYTES = 26;
export const FRAME_OVERHEAD_BYTES = 30;
export const FLAG_DEFLATED = 1;
export const FLAG_AGE = 2;
const KNOWN_FLAGS = FLAG_DEFLATED | FLAG_AGE;
export const TRANSFER_ID_BYTES = 6;

export interface QrFrame {
  flags: number;
  transferId: Uint8Array;
  /** Number of source blocks. */
  k: number;
  /** Frame sequence number: < k is source block `seq`, >= k is a repair block. */
  seq: number;
  /** Length of the (possibly compressed) payload in bytes. */
  payloadLen: number;
  payloadCrc32: number;
  /** Exactly `blockSize` bytes. */
  block: Uint8Array;
}

/** Number of source blocks for a payload (at least 1, so an empty payload is still one frame). */
export function blockCount(payloadLen: number, blockSize: number): number {
  return Math.max(1, Math.ceil(payloadLen / blockSize));
}

export function encodeFrame(f: QrFrame): Uint8Array {
  if (f.transferId.length !== TRANSFER_ID_BYTES)
    throw new QrError("argument", "transferId must be 6 bytes");
  const out = new Uint8Array(FRAME_OVERHEAD_BYTES + f.block.length);
  const v = new DataView(out.buffer);
  out[0] = 0x50; // P
  out[1] = 0x51; // Q
  out[2] = FRAME_VERSION;
  out[3] = f.flags;
  out.set(f.transferId, 4);
  v.setUint16(10, f.k);
  v.setUint32(12, f.seq);
  v.setUint32(16, f.payloadLen);
  v.setUint32(20, f.payloadCrc32);
  v.setUint16(24, f.block.length);
  out.set(f.block, FRAME_HEADER_BYTES);
  v.setUint32(out.length - 4, crc32(out.subarray(0, out.length - 4)));
  return out;
}

export function decodeFrame(bytes: Uint8Array): QrFrame {
  if (bytes.length < FRAME_OVERHEAD_BYTES + 1) throw new QrError("frame", "frame too short");
  if (bytes[0] !== 0x50 || bytes[1] !== 0x51) throw new QrError("frame", "bad magic");
  if (bytes[2] !== FRAME_VERSION) throw new QrError("frame", "unsupported frame version");
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (v.getUint32(bytes.length - 4) !== crc32(bytes.subarray(0, bytes.length - 4))) {
    throw new QrError("frame", "frame checksum mismatch");
  }
  const flags = bytes[3]!;
  if ((flags & ~KNOWN_FLAGS) !== 0) throw new QrError("frame", "unknown flags");
  const k = v.getUint16(10);
  const seq = v.getUint32(12);
  const payloadLen = v.getUint32(16);
  const blockSize = v.getUint16(24);
  if (blockSize < QR_MIN_BLOCK_SIZE || blockSize > QR_MAX_BLOCK_SIZE)
    throw new QrError("frame", "block size out of range");
  if (bytes.length !== FRAME_OVERHEAD_BYTES + blockSize)
    throw new QrError("frame", "block length mismatch");
  if (payloadLen > QR_HARD_CAP_BYTES)
    throw new QrError("too-large", "payload exceeds the hard cap");
  if (k !== blockCount(payloadLen, blockSize))
    throw new QrError("frame", "block count does not match payload length");
  if (k > QR_MAX_BLOCKS) throw new QrError("too-large", "too many blocks");
  return {
    flags,
    transferId: bytes.slice(4, 10),
    k,
    seq,
    payloadLen,
    payloadCrc32: v.getUint32(20),
    block: bytes.slice(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + blockSize),
  };
}

export function frameToText(f: QrFrame): string {
  return base45Encode(encodeFrame(f));
}

export function frameFromText(text: string): QrFrame {
  return decodeFrame(base45Decode(text));
}
