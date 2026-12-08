# QR frame codec vectors

`vectors.json` pins the multi-frame QR codec so that another implementation (for example a Rust twin) can reuse it. All hex is lowercase. Regenerate with `UPDATE_FIXTURES=1` (only when the file is missing), and change the codec and these vectors together.

- `base45`: RFC 9285 vectors (`hex` bytes to `text`).
- `crc32`, `sha256`: primitive vectors.
- `rng`: xoshiro128** seeded with the first 16 bytes of SHA-256(transferId followed by `seq` as u32 big-endian); `first8` are the first outputs.
- `indices`: source block indices XORed into frame `seq` (`seq < k` is the block itself). Degree `d = lo + next() % (hi - lo + 1)` with `hi = min(k, 32)`, `lo = max(1, hi / 2)`, then a partial Fisher-Yates with `j = i + next() % (k - i)`; the result is sorted. Integer arithmetic only.
- `transfer`: a full example. `payloadHex` is split into `k` blocks of `blockSize` bytes (last block zero padded); `frames[].text` are the Base45 frame strings. Frame layout is in `packages/core/src/share/qr/frame.ts`.
