# Cargo Protocol Adapter

Flarehouse's Cargo registry adapter lives under [`src/protocols/cargo/`](../src/protocols/cargo/) and is mounted at `/cargo`. It implements the Cargo sparse registry index protocol and authenticated Web API using Web Platform APIs (`Request`, `Response`, `URL`, `TextEncoder`, `TextDecoder`, `crypto.subtle`) plus `effect`, `semver`, and `fflate`, compatible with both Cloudflare Workers and Bun.

## Supported Endpoints

All paths below are relative to the `/cargo` mount (`registry.path`).

| Method        | Path                                               | Required Grant    | Description                                                                                                                          |
| ------------- | -------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`, `HEAD` | `/config.json` (or `/index/config.json`)           | authenticated     | Sparse registry configuration (`dl`, `api`, `"auth-required": true`), with `ETag` / `If-None-Match` (`304`).                         |
| `GET`, `HEAD` | `/<prefix>/<crate>` (or `/index/<prefix>/<crate>`) | `read`            | Sparse index NDJSON entry for a crate (`1/<c>`, `2/<cc>`, `3/<c>/<ccc>`, `<cc>/<cc>/<name>`), with `ETag` / `If-None-Match` (`304`). |
| `PUT`         | `/api/v1/crates/new`                               | `publish`         | Publishes an immutable `.crate` gzip tarball using Cargo's binary wire format (`u32le jsonLen + json + u32le crateLen + crate`).     |
| `GET`, `HEAD` | `/api/v1/crates/<crate>/<version>/download`        | `read`            | Downloads the immutable `.crate` archive via `registry.download` (`ETag`, `Range`, `HEAD`).                                          |
| `DELETE`      | `/api/v1/crates/<crate>/<version>/yank`            | `manage`          | Marks a published version as yanked (`yanked: true` in the sparse index).                                                            |
| `PUT`         | `/api/v1/crates/<crate>/<version>/unyank`          | `manage`          | Restores a yanked version (`yanked: false` in the sparse index).                                                                     |
| `GET`, `HEAD` | `/api/v1/crates`                                   | `read` (filtered) | Searches read-accessible crates (`?q=...&per_page=...`, matching `-` and `_` equivalently).                                          |

## Security & Validation

- **Authentication & authorization first:** Flarehouse core accepts Cargo's raw `Authorization: <token>` header (as well as `Bearer` and `Basic`). `config.json` advertises `"auth-required": true` so Cargo authenticates index reads and `.crate` downloads. `publish` grants are enforced immediately after metadata parsing and **before** decompressing the `.crate` archive. `read`, `publish`, and `manage` are enforced independently on every request, including cached `304` sparse index reads.
- **Crate naming & paths:** Crate names are validated against Cargo ASCII rules (`[a-zA-Z][a-zA-Z0-9_-]{0,63}`), canonicalized to lowercase for storage and grants, and checked against reserved names (`__proto__`, `prototype`, `constructor`). Sparse index requests must match the exact lowercase prefix for the crate's length.
- **Streaming `.crate` archive inspection:** A [configurable request budget](self-host.md#upload-limits) defaults to 100 MB including framing. The 1 MiB JSON metadata is parsed before the streamed archive. Versions must be strict SemVer 2.0.0. Archives are validated through a streaming `fflate.Gunzip` + POSIX ustar/PAX/GNU tar validator (64 MiB default decompressed cap, 10,000 entry cap) that checks tar header checksums, rejects path traversal (`..`), absolute paths, backslashes, device/FIFO special files, and escaping symlinks/hardlinks, and verifies `<name>-<version>/Cargo.toml` is present.
- **Immutability & Cargo error format:** Attempting to overwrite an existing version with different bytes fails with `409 Conflict` in Cargo's `{ "errors": [{ "detail": "..." }] }` JSON format.
- **Dependency & feature fidelity:** Renamed dependencies (`explicit_name_in_toml`) are mapped to index `name` + `package` fields, and `dep:` / `?/` weak-dependency features automatically emit `"v": 2` in sparse index lines.

## Client Configuration (Cargo)

Add the sparse registry and token provider to `.cargo/config.toml`:

```toml
[registries.flarehouse]
index = "sparse+https://registry.example.com/cargo/"

[registry]
global-credential-providers = ["cargo:token"]
```

Provide the token via environment variable (recommended for CI and local shells):

```bash
export CARGO_REGISTRIES_FLAREHOUSE_TOKEN="$FLAREHOUSE_TOKEN"
```

### Publish, Depend, Yank, and Search

```bash
# Publish a crate
cargo publish --registry flarehouse

# Depend on a crate in Cargo.toml:
# my-crate = { version = "0.1.0", registry = "flarehouse" }

# Yank / unyank a version (requires manage grant)
cargo yank --registry flarehouse --version 0.1.0 my-crate
cargo yank --registry flarehouse --undo --version 0.1.0 my-crate

# Search crates
cargo search --registry flarehouse my-crate
```

## Testing & Native Smoke Suite

Run protocol unit tests with Vitest:

```bash
bunx vitest run src/protocols/cargo/cargo.test.ts
```

Run the isolated native `cargo` smoke roundtrip (ephemeral local Flarehouse server + temp `CARGO_HOME`):

```bash
bun run smoke cargo
```

Run `bun run smoke:worker cargo` to repeat this against local workerd and simulated R2.

## Known Limitations

- **Crate owners API:** Single-owner registry; `/api/v1/crates/<name>/owners` is not implemented (access is managed via scoped Flarehouse API tokens).
