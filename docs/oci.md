# OCI Distribution Protocol (`/v2`)

Flarehouse supports the OCI Distribution workflows listed below, including Docker Schema 2 manifests. Native client checks use ORAS. Docker Engine and large container workloads require separate verification.

## Endpoints

| Endpoint                        | Methods                         | Purpose                                                                                                          |
| ------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `/v2/`                          | `GET`, `HEAD`                   | Registry V2 API version check (`Docker-Distribution-Api-Version: registry/2.0`)                                  |
| `/v2/_catalog`                  | `GET`, `HEAD`                   | Paginated list (`n`, `last`, `Link`) of readable OCI repositories                                                |
| `/v2/<name>/blobs/<digest>`     | `GET`, `HEAD`                   | Check or download a blob (`ETag`, `Range`, `Docker-Content-Digest`)                                              |
| `/v2/<name>/blobs/uploads/`     | `POST`                          | Start upload session (`202`), monolithic upload (`?digest=`), or authorized cross-repo mount (`?mount=&from=`)   |
| `/v2/<name>/blobs/uploads/<id>` | `GET`, `PATCH`, `PUT`, `DELETE` | Query upload offset (`204`), append chunk (`Content-Range` or streamed), finalize with `?digest=`, or cancel     |
| `/v2/<name>/manifests/<ref>`    | `GET`, `HEAD`, `PUT`, `DELETE`  | Fetch, check, or publish manifests by tag or digest; `DELETE` removes tags only (immutable digests return `405`) |
| `/v2/<name>/tags/list`          | `GET`, `HEAD`                   | Paginated list (`n`, `last`, `Link`) of manifest tags in `<name>`                                                |
| `/v2/<name>/referrers/<digest>` | `GET`, `HEAD`                   | OCI 1.1 Referrers Image Index with optional `?artifactType=` filter (`OCI-Filters-Applied: artifactType`)        |

## Supported Media Types

- OCI Image Manifest v1: `application/vnd.oci.image.manifest.v1+json`
- Docker Image Manifest V2, Schema 2: `application/vnd.docker.distribution.manifest.v2+json`
- OCI Image Index v1: `application/vnd.oci.image.index.v1+json`
- Docker Manifest List V2, Schema 2: `application/vnd.docker.distribution.manifest.list.v2+json`

## Flarehouse Storage Mapping

Each OCI repository `<name>` is stored as a Flarehouse package with `format: "oci"`:

- **Blobs**: release `version` is the canonical digest (`sha256:<64-lowercase-hex>`), single immutable file named `blob`.
- **Manifests**: release `version` is the manifest's `sha256:<hex>` digest computed over the exact raw bytes, single immutable file named `manifest` preserving the manifest `Content-Type`.
- **Tags**: `PackageInfo.tags` maps each tag name to its manifest digest.

## Authentication and Permissions

Authentication (`Basic` with token as password, or `Bearer <token>`) and `401` challenges are enforced by the registry core before dispatch. Every operation enforces repository-scoped grants:

- `read`: `GET`/`HEAD` blobs, manifests, tags list, referrers, catalog (filtered), and verifying referenced layers/manifests on manifest push.
- `publish`: starting/appending/canceling/completing blob uploads and publishing new manifests (with optional initial tag assignment).
- `manage`: moving or adding tags on an already-published manifest (e.g. `oras tag`) and deleting tags (`DELETE /v2/<name>/manifests/<tag>`).

Upload sessions are scoped by actor + repository and expire after 24 hours.

## Security and Integrity Controls

- **Strict validation**: repository names, tags, digests, and upload IDs reject percent-encoding, traversal, and reserved property names (`__proto__`, `prototype`, `constructor`).
- **Digest verification**: every uploaded blob and digest-addressed manifest is verified against its SHA-256 hash; inline descriptor `data` is also verified.
- **Same-repo reference integrity**: every `config` and `layers` entry in an image manifest must exist as a `blob` in the same repository with matching size and SHA-256; every `manifests` entry in an image index must exist as a `manifest` in the same repository (no self-cycles).
- **No external URLs**: descriptors containing `urls` (foreign/external layers) are rejected with `400 MANIFEST_INVALID`.
- **No cross-repo leaks**: `?mount=<digest>&from=<source>` only mounts if the caller already holds `read` permission on `<source>` (copying verified bytes into the destination repo); otherwise it silently falls back to `202 Accepted` without revealing whether the blob exists in `<source>`.
- **Immutability**: published blobs and manifests cannot be overwritten or deleted (`405 UNSUPPORTED` on digest `DELETE`).

## Limits and Current Phase Notes

- Finish active uploads before moving from the original single-object release. Pending sessions from that release must restart. Published blobs and manifests remain readable.
- The [upload budget](self-host.md#upload-limits) defaults to 100 MB for the assembled blob. Each request must also fit the operator's ingress limits. An upload accepts up to 1,024 stored parts. Larger PATCH bodies may span several 8 MiB parts.
- Each PATCH extends a private manifest conditionally. Finalization verifies the full digest and seals the exact observed revision before publishing. A conflicting append cannot disappear behind a successful finalize. A failed digest leaves the session available for retry.
- **Maximum manifest size**: 4 MiB per manifest, at most 1,024 descriptors per manifest/index, at most 256 annotations per manifest or descriptor.
- **Digest algorithm**: `sha256` only.
- **Upload session TTL**: 24 hours; sessions are scoped to the originating actor and repository. Out-of-order `PATCH`/`PUT` offsets return `416` with `Location`, `Range`, and `Docker-Upload-UUID` recovery headers.
- **Docker Schema 1**: unsupported (Schema 2 / OCI v1.1 only).

## ORAS example

Supply a scoped token from your secret manager. Use `read` and `publish` for a new artifact, plus `manage` when tagging a previously published digest. Log in using a temporary credential directory.

```sh
(
  set -eu
  dir=$(mktemp -d)
  trap 'rm -f "$dir/config.json" && rmdir "$dir"' EXIT
  printf '%s' "$FLAREHOUSE_TOKEN" | oras login registry.example.com \
    --registry-config "$dir/config.json" --username flarehouse --password-stdin
  oras push --registry-config "$dir/config.json" registry.example.com/team/model:1.0.0 \
    ./model.bin:application/octet-stream
)
```

Run `bun run smoke oci` and `bun run smoke:worker oci` for isolated local ORAS push, pull, copy, referrer and resumable upload checks. Use `--plain-http` only for a trusted loopback instance.
