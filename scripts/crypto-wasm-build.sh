#!/usr/bin/env bash
# Builds the WebAssembly package packages/crypto-wasm/wasm/ from crates/postapad-crypto.
#
#   scripts/crypto-wasm-build.sh          build and write the files (commit them)
#   scripts/crypto-wasm-build.sh --check  build into a temporary folder and fail unless the bytes
#                                         equal the committed files (CI)
#
# The build runs only inside a pinned Linux container (Docker), never natively: the same image,
# toolchain (rust-toolchain.toml), lockfile, wasm-bindgen version and path remapping give the same
# bytes on every machine. A native build differs (Windows paths) and can embed the builder's home
# folder in panic locations, so it must never be committed. Cargo and tool downloads are cached in
# named Docker volumes; they do not influence the output.
set -euo pipefail

IMAGE="rust:1.93@sha256:ecbe59a8408895edd02d9ef422504b8501dd9fa1526de27a45b73406d734d659"
WASM_BINDGEN_VERSION="0.2.130"
OUT_NAME="postapad_crypto"

root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/packages/crypto-wasm/wasm"
mode="${1:-write}"
case "$mode" in write | --check) ;; *) echo "usage: $0 [--check]" >&2; exit 2 ;; esac

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

# Git Bash on Windows: hand Docker Windows paths and stop MSYS from rewriting the arguments.
mount_root="$root"
mount_out="$out"
if pwd -W >/dev/null 2>&1; then
  export MSYS_NO_PATHCONV=1
  mount_root="$(cd "$root" && pwd -W)"
  mount_out="$(cd "$out" && pwd -W)"
fi

docker run --rm \
  -v "$mount_root:/work:ro" \
  -v "$mount_out:/out" \
  -v postapad-crypto-wasm-cargo:/usr/local/cargo/registry \
  -v postapad-crypto-wasm-rustup:/usr/local/rustup \
  -v postapad-crypto-wasm-tools:/opt/tools \
  -e WASM_BINDGEN_VERSION="$WASM_BINDGEN_VERSION" \
  -e OUT_NAME="$OUT_NAME" \
  -w /work \
  "$IMAGE" bash -euo pipefail -c '
    rustup show active-toolchain >/dev/null
    rustup target add wasm32-unknown-unknown >/dev/null 2>&1
    if ! /opt/tools/bin/wasm-bindgen --version 2>/dev/null | grep -qx "wasm-bindgen $WASM_BINDGEN_VERSION"; then
      cargo install wasm-bindgen-cli --version "$WASM_BINDGEN_VERSION" --locked --root /opt/tools --quiet
    fi
    export CARGO_TARGET_DIR=/tmp/target
    export RUSTFLAGS="--remap-path-prefix=/usr/local/cargo=/cargo --remap-path-prefix=/work=/src"
    cargo build --quiet --locked -p postapad-crypto --target wasm32-unknown-unknown --profile wasm-release
    /opt/tools/bin/wasm-bindgen "$CARGO_TARGET_DIR/wasm32-unknown-unknown/wasm-release/postapad_crypto.wasm" \
      --target web --out-dir /out --out-name "$OUT_NAME"
    chmod -R a+rwX /out
  '

files=("$OUT_NAME.js" "$OUT_NAME.d.ts" "${OUT_NAME}_bg.wasm" "${OUT_NAME}_bg.wasm.d.ts")
for f in "${files[@]}"; do
  [ -f "$out/$f" ] || { echo "missing build output: $f" >&2; exit 1; }
  # No build machine paths in a published artifact (fixed strings; grep status 2 is an error).
  set +e
  grep -aqF -e '/home/' -e '/Users/' -e '/root/' -e '\Users\' -e ':\Users' "$out/$f"
  found=$?
  set -e
  if [ "$found" -ne 1 ]; then
    echo "build output $f contains a local path (or grep failed: $found)" >&2
    exit 1
  fi
done
extra="$(cd "$out" && ls -A | grep -vxF -e "${files[0]}" -e "${files[1]}" -e "${files[2]}" -e "${files[3]}" || true)"
[ -z "$extra" ] || { echo "unexpected build output: $extra" >&2; exit 1; }

if [ "$mode" = "--check" ]; then
  status=0
  for f in "${files[@]}"; do
    if ! cmp -s "$out/$f" "$dest/$f"; then
      echo "packages/crypto-wasm/wasm/$f differs from a fresh build" >&2
      status=1
    fi
  done
  [ "$status" -eq 0 ] && echo "crypto-wasm: committed files equal a fresh container build."
  exit "$status"
fi

mkdir -p "$dest"
for f in "${files[@]}"; do cp "$out/$f" "$dest/$f"; done
(cd "$dest" && sha256sum "${files[@]}")
