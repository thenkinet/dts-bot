# The portable Rust engine (read-only). ONE recipe for every host: Cloudflare Containers (x86) and a small
# AWS Tokyo server (x86 t3, or ARM t4g: the same file builds both). The program is fully static (musl),
# so the final image holds the program and nothing else: no shell, no package, no key (~4 MB).
FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
RUN cargo build --release --locked && strip target/release/dts-engine

FROM scratch
COPY --from=build /src/target/release/dts-engine /dts-engine
EXPOSE 8080
ENTRYPOINT ["/dts-engine"]
