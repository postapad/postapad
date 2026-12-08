# Pinned, reproducible build of the relay wasm (rust:1.93 on Linux, wasm-bindgen 0.2.130).
# Build ONLY here: a Windows build embeds the developer's home path in panic locations and differs in bytes.
# Do not run by hand; use build/build.sh.
FROM rust:1.93-bookworm@sha256:7c4ae649a84014c467d79319bbf17ce2632ae8b8be123ac2fb2ea5be46823f31

# The repository's rust-toolchain.toml pins an exact release, and cargo in /src uses that one, not the image's
# default 1.93.x. Install exactly it, with the wasm target, so nothing is downloaded at build time.
# Keep in step with rust-toolchain.toml (scripts/ci-workflow.test.ts checks it).
RUN rustup toolchain install 1.93.0 --profile minimal --target wasm32-unknown-unknown \
 && cargo +1.93.0 install wasm-bindgen-cli --version 0.2.130 --locked

WORKDIR /src
COPY build/in-container.sh /usr/local/bin/pp-relay-wasm
RUN chmod +x /usr/local/bin/pp-relay-wasm
ENTRYPOINT ["pp-relay-wasm"]
