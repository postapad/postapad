# Postapad server image: a static musl build of `postapad` with the server feature, on a minimal
# non-root base. Build from the repository root:
#   docker build -f docker/server.Dockerfile -t postapad-server .
#
# Run `postapad serve init` once on an empty /data volume, then `postapad serve`. Addresses are
# configuration in /data/server.toml; nothing is baked into the image.

FROM rust:1.93.0-alpine@sha256:69d7b9d9aeaf108a1419d9a7fcf7860dcc043e9dbd1ab7ce88e44228774d99e9 AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
RUN cargo build --release --locked -p postapad-cli --features server,bot \
    && mkdir -p /out/data \
    && cp target/release/postapad /out/postapad

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
# 65532 is the base image's non-root user; a new named volume inherits this ownership.
COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build /out/postapad /usr/local/bin/postapad
USER 65532:65532
ENV POSTAPAD_SERVER_DATA=/data
VOLUME ["/data"]
EXPOSE 8787
ENTRYPOINT ["postapad"]
CMD ["serve"]
