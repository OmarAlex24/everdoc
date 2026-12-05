# Acme guide

Run the server with `acme serve --port 8080` (or set `ACME_PORT`). It needs `DATABASE_URL`.

The web app lists todos with `GET /api/v1/todos` and validates titles in WebAssembly
(`acme-wasm`). The daemon protocol lives in [the proto crate](../crates/acme-proto/src/lib.rs).
