#!/bin/bash
# Builds relay-cf/pkg/ (wasm + JS glue) in the pinned container. Needs Docker.
# Never copy a wasm built outside this container into the repository or a release.
set -euo pipefail
cd "$(dirname "$0")/../.."          # repository root
out="$(pwd)/relay-cf/pkg"
mkdir -p "$out"
docker build -t postapad-relay-wasm-build -f relay-cf/build/Dockerfile relay-cf
# MSYS_NO_PATHCONV keeps Git Bash on Windows from rewriting the container paths.
MSYS_NO_PATHCONV=1 docker run --rm \
  -v "$(pwd):/src:ro" -v "$out:/out" \
  postapad-relay-wasm-build
echo "wrote $out"
