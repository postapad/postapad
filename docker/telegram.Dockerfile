# Postapad Telegram bot host image: a static musl build of `postapad-telegram` on a minimal non-root
# base that carries the CA certificates the bot needs to reach api.telegram.org over HTTPS. Build from the
# repository root:
#   docker build -f docker/telegram.Dockerfile -t postapad-telegram .
#
# Mount a config file at /config/telegram.toml and a volume at /data (the host's state).

FROM rust:1.93.0-alpine@sha256:69d7b9d9aeaf108a1419d9a7fcf7860dcc043e9dbd1ab7ce88e44228774d99e9 AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
RUN cargo build --release --locked -p postapad-telegram \
    && strip target/release/postapad-telegram \
    && mkdir -p /out/data

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
# 65532 is the base image's non-root user; a new named volume inherits this ownership.
COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build /src/target/release/postapad-telegram /usr/local/bin/postapad-telegram
USER 65532:65532
ENV POSTAPAD_TELEGRAM_CONFIG=/config/telegram.toml
VOLUME ["/data"]
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["postapad-telegram", "healthcheck"]
ENTRYPOINT ["postapad-telegram"]
