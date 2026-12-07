FROM rust:1.99.0-bookworm@sha256:114c7a4425406451c2866b6aafe69fe29b1b298832db1277d411ac73c82d04d6 AS build
WORKDIR /app
COPY rust-toolchain.toml Cargo.toml Cargo.lock ./
RUN rustup component add rustfmt clippy --toolchain 1.99.0
COPY build.rs ./
COPY src ./src
ARG TRIVIA_BUILD_ID
ARG TRIVIA_GIT_SHA
ARG TRIVIA_GIT_DIRTY
RUN cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked && cargo build --locked

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
COPY --from=build /app/target/debug/trivia-rust-prototype /usr/local/bin/
USER 65534:65534
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/trivia-rust-prototype"]
