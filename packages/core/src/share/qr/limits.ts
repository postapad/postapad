/** Soft cap on the (compressed) payload carried by QR frames: beyond it the UI warns (about 90 s of scanning). */
export const QR_SOFT_CAP_BYTES = 256 * 1024;
/** Hard cap: larger payloads are refused by sender and receiver; offer a file or the relay instead. */
export const QR_HARD_CAP_BYTES = 1024 * 1024;
/** Default block size in bytes (frame = 30 B header + block, then Base45). */
export const QR_DEFAULT_BLOCK_SIZE = 512;
/** Dense block size for the sender's "dense" toggle. */
export const QR_DENSE_BLOCK_SIZE = 800;
/** Smallest block size a receiver accepts (tiny blocks would mean a huge block count for a given payload). */
export const QR_MIN_BLOCK_SIZE = 64;
/** Most source blocks (k) a transfer may have; the receiver keeps a k-bit row per block, so this bounds its memory. */
export const QR_MAX_BLOCKS = 4096;
/** Largest block size a receiver accepts. */
export const QR_MAX_BLOCK_SIZE = 4096;
/** Default cap on the inflated payload size (guards against decompression bombs). */
export const QR_DEFAULT_MAX_INFLATED_BYTES = 16 * 1024 * 1024;
