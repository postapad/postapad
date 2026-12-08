# Pinned, reproducible build of the relay wasm (rust:1.93 on Linux, wasm-bindgen 0.2.130).
# Build ONLY here: a Windows build embeds the developer's home path in panic locations and differs in bytes.
# Do not run by hand; use build/build.sh.
FROM rust:1.93-bookworm@sha256:7c4ae649a84014c467d79319bbf17ce2632ae8b8be123ac2fb2ea5be46823f31

RUN rustup target add wasm32-unknown-unknown \
 && cargo install wasm-bindgen-cli --version 0.2.130 --locked

WORKDIR /src
COPY build/in-container.sh /usr/local/bin/pp-relay-wasm
RUN chmod +x /usr/local/bin/pp-relay-wasm
ENTRYPOINT ["pp-relay-wasm"]
