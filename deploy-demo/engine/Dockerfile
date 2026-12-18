# Step 1: compile the Rust program (std only, no crates).
FROM rust:1-alpine AS build
WORKDIR /src
COPY Cargo.toml .
COPY src ./src
RUN cargo build --release

# Step 2: a tiny image with only the program in it.
FROM alpine:3.20
COPY --from=build /src/target/release/demo-engine /usr/local/bin/demo-engine
EXPOSE 8080
CMD ["demo-engine"]
