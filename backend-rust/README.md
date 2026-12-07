# Trivia Laravel for Rust transport prototype

This disposable experiment serves `GET /health` and Socket.IO’s default namespace at
`/socket.io/` from one Rust HTTP listener. Laravel registers the JSON health route.
The application boots Laravel and uses its public `Application::into_router` API to
mount the socketioxide Tower service through Axum’s `route_service`. The HTTPS test
terminates TLS outside the application and forwards both paths to that listener.

The only Socket.IO command is a `JoinMatch` fixture. A valid envelope returns a
native callback ACK with `status: "rejected"` and `error.code: "MATCH_NOT_FOUND"`
without a version field. Invalid envelopes with a decoded JSON argument return
`INVALID_REQUEST`. This probe covers the wire protocol and ACK shape. Browser
Origin checks, cookies, authentication, logout, snapshots, gameplay, and persistence
are outside its scope. The Angular app requires authentication before opening its
socket, so the test exercises the same client package from Node.js.

## Start the standalone prototype

From the repository root, use Docker Compose v2.20 or later:

```sh
docker compose -f compose.backend-rust.yml up -d --build
docker compose -f compose.backend-rust.yml port prototype 3000
```

The default project is `trivia-rust`. Docker publishes an available port on
`127.0.0.1`. Send `GET /health` to the printed HTTP address and use that same
address for Socket.IO. Stop the prototype with
`docker compose -f compose.backend-rust.yml down`.

The [frontend diagnostics setup](../frontend/README.md#development-backend-selector-and-diagnostics)
shows how to enable `/version` and `diag:echo` and connect the existing HTTPS
frontend. The Compose build accepts `TRIVIA_BUILD_ID`, `TRIVIA_GIT_SHA`, and
`TRIVIA_GIT_DIRTY` from the shell or via `build --build-arg`. A cached artifact
keeps its existing build ID.

The older `-f backend-rust/compose.yml` command uses the same service definition
and retains its `backend-rust` default project name.

## Run the checks

From the repository root, with Docker Compose, Node.js 26.14.0, OpenSSL, and the
existing frontend dependencies installed:

```sh
(
  set -eu
  project="trivia-rust-probe-$$"
  compose() { docker compose -p "$project" -f compose.backend-rust.yml "$@"; }
  trap 'compose down' EXIT
  compose up --build -d
  endpoint="$(compose port prototype 3000)"
  TRIVIA_RUST_PORT="${endpoint##*:}" node --test backend-rust/tests/socket-https.test.mjs
  container="$(compose ps -q prototype)"
  compose stop -t 5
  test "$(docker inspect -f '{{.State.ExitCode}}' "$container")" = 0
)
```

The Docker build runs Rust formatting, Clippy, unit tests, and a locked build.
Compose asks Docker for an available loopback port. The Node.js test generates a
temporary locally trusted certificate and opens its own ephemeral loopback port.
It checks the health response, polling-to-WebSocket upgrade, and the native ACKs
using the frontend’s installed Socket.IO client.

Rust 1.99.0, Laravel for Rust 0.2.0 beta, socketioxide 0.18.9, Tokio 1.52.3,
and serde_json 1.0.150 are pinned in the toolchain and Cargo manifest. Cargo.lock
pins transitive crates, including Axum 0.8.9 and engineioxide 0.17.9. The test checks
the installed Socket.IO client version is 4.8.4.

[Laravel routing guide](https://github.com/laravel/rust-framework/blob/0.x/docs/routing.md) ·
[Laravel application API](https://docs.rs/laravel-rust/latest/laravel/foundation/struct.Application.html) ·
[Socketioxide API](https://docs.rs/socketioxide/0.18.9/socketioxide/)
