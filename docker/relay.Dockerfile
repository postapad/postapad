# Postapad relay image. Build from the repository root:
#   docker build -f docker/relay.Dockerfile -t postapad-relay .
# Static musl binary on an empty base: no shell, no package manager, runs as a non-root user.

FROM rust:1.93.0-alpine3.22@sha256:efc08a6cc70a6ad8bdcf24176e3e0bdbbc7b984e7471fabf78b90de33b136f51 AS build
WORKDIR /src
RUN apk add --no-cache musl-dev
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p postapad-relay-native \
    && strip target/release/postapad-relay

FROM scratch
COPY --from=build /src/target/release/postapad-relay /postapad-relay
# Numeric user: the image has no /etc/passwd.
USER 65532:65532
# Inside a container the relay must listen on all interfaces; publish the port on loopback or behind a proxy.
ENV POSTAPAD_RELAY_BIND=0.0.0.0:8787
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["/postapad-relay", "healthcheck"]
ENTRYPOINT ["/postapad-relay"]
# Mount a config file and point to it with --config /config/relay.toml, or use POSTAPAD_RELAY_* variables.
