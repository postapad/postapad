#!/bin/sh
# Runs inside the container. /src is the repository (read-only is fine), /out receives the files.
set -eu

# Keep absolute paths (checkout, cargo registry, rustup) out of panic locations.
REMAP="--remap-path-prefix=/src=/postapad --remap-path-prefix=/usr/local/cargo=/cargo --remap-path-prefix=/usr/local/rustup=/rustup"
export RUSTFLAGS="$REMAP"
export CARGO_PROFILE_RELEASE_OPT_LEVEL=z
export CARGO_PROFILE_RELEASE_LTO=true
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
export CARGO_PROFILE_RELEASE_PANIC=abort
export CARGO_PROFILE_RELEASE_STRIP=false
export CARGO_TARGET_DIR=/tmp/target

cd /src
cargo build -p postapad-relay-cf --release --locked --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir /out --out-name postapad_relay_cf \
  /tmp/target/wasm32-unknown-unknown/release/postapad_relay_cf.wasm
sha256sum /out/postapad_relay_cf_bg.wasm /out/postapad_relay_cf.js
