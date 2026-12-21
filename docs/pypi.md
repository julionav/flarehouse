# PyPI Protocol Adapter

Flarehouse's Python package adapter lives under [`src/protocols/pypi/`](../src/protocols/pypi/) and is mounted at `/pypi`. It implements the PEP 503 HTML Simple Repository API, PEP 691 JSON Simple Repository API (`1.1`), PEP 658 / PEP 714 wheel core metadata sidecars (`.metadata`), PEP 592 yank reporting, and the PyPI Legacy Upload API compatible with `uv publish`, `twine upload`, `uv pip install`, and `pip install`.

## Supported Endpoints

All paths below are relative to the `/pypi` mount (`registry.path`).

| Method        | Path                                        | Required Grant    | Description                                                                                                                                                                                                                          |
| ------------- | ------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`, `HEAD` | `/simple` or `/simple/`                     | `read` (filtered) | Root Simple index listing read-accessible packages (PEP 691 JSON or PEP 503 HTML via `Accept`, with `ETag` and `Vary: Accept`).                                                                                                      |
| `GET`, `HEAD` | `/simple/<package>` or `/simple/<package>/` | `read`            | Project Simple index listing release files with `sha256`, `requires-python`, `core-metadata` / `data-dist-info-metadata` (PEP 658/714), `size`, `upload-time`, and `yanked` status, with `ETag` / `304`.                             |
| `GET`, `HEAD` | `/packages/<package>/<version>/<filename>`  | `read`            | Immutable distribution and `.metadata` sidecar download via `registry.download` (supports `ETag`, `Range`, and `HEAD`).                                                                                                              |
| `POST`        | `/legacy`, `/legacy/`, or `/`               | `publish`         | Legacy multipart upload endpoint (`:action=file_upload`). Appends new immutable files to an existing release (`append: true`) for multi-file releases (wheels + sdist) and automatically stores PEP 658 `<wheel>.metadata` sidecars. |

## Security & Validation

- **PEP 503 canonicalization & auth-first:** Package names are normalized with `re.sub(r"[-_.]+", "-", name).lower()` before permission checks and storage, so grants on `my-pkg` cover `My_Pkg`, `my.pkg`, and `my-pkg`. Reserved names (`__proto__`, `prototype`, `constructor`) are rejected. `publish` permission is enforced before archive inspection or hashing.
- **Multi-file releases & PEP 658 metadata:** Each release can hold multiple distinct files (for example, an sdist `.tar.gz`/`.zip` plus platform-specific and pure-Python `.whl` files) uploaded across separate requests using `append: true`. Publish-only tokens do not require a `read` grant. Wheel uploads automatically extract `<dist>-<ver>.dist-info/METADATA` and store it as an immutable `<wheel>.metadata` sidecar advertised via `core-metadata` / `data-dist-info-metadata`, allowing `uv` and `pip` to resolve dependencies without multiple Range requests per wheel.
- **Safe archive inspection:** Versions are validated against PEP 440. Filenames must be single path segments matching `.whl` (PEP 427), `.tar.gz`, or `.zip` and match the uploaded package name and version. Wheels and `.zip` sdists are validated via Central Directory parsing (rejecting ZIP64 bombs, declared uncompressed size over the configured budget, >10,000 entries, path traversal) and bounded streaming inflation (1 MiB cap) of only `METADATA` / `PKG-INFO`, verifying embedded `Name:` and `Version:` match the upload and using `Requires-Python:`/`Summary:` as metadata fallbacks. `.tar.gz` sdists are validated via streaming `fflate.Gunzip` + POSIX tar inspection (64 MiB default decompressed cap, 10,000 entries, checksum & traversal checks, `PKG-INFO` verification). Client-supplied `sha256_digest` fields are verified against the uploaded bytes.
- **Bounded uploads & safe rendering:** The [configured request budget](self-host.md#upload-limits) defaults to 100 MB including multipart overhead. The parser streams one file, allows up to 512 parts and bounds form metadata to 1 MiB with 16 KiB per header block. HTML Simple index output escapes all attributes and text nodes. Cached `304` reads still enforce `read` grants first.

## Publishing and installing

Use a scoped publish token supplied by your secret manager. Set it in the environment of the chosen upload tool.

```sh
UV_PUBLISH_TOKEN="$FLAREHOUSE_TOKEN" \
  uv publish --publish-url https://registry.example.com/pypi/legacy/ dist/*
```

For Twine use `TWINE_USERNAME=__token__` and `TWINE_PASSWORD` in the environment with `twine upload --repository-url https://registry.example.com/pypi/legacy/ dist/*`. Both clients use the token as the Basic password. The upload route also accepts Bearer authentication.

For installation use a separate read token. Configure a protected `~/.netrc` entry for the dedicated HTTPS hostname with login `__token__` and your token as password. Restrict file permissions to the owner. Use the private Simple index directly, and clear any inherited extra indexes for this environment.

```sh
uv pip install --index-url https://registry.example.com/pypi/simple/ internal-wheel==1.0.0
python -m pip install --index-url https://registry.example.com/pypi/simple/ internal-wheel==1.0.0
```

If a project mixes public and private dependencies, route private names to an explicit named index using the client’s package-source mapping and a reviewed lockfile. Flarehouse does not automatically fetch public dependencies.

## Verification

`bun run smoke pypi` and `bun run smoke:worker pypi` create isolated test releases, caches and environments and exercise native uv publishing and pip and uv installation.

## Known Limitations

- **Yanking via CLI:** PyPI does not define a standard HTTP API for yanking; yank releases through Flarehouse's console or management API, and the Simple index immediately advertises `data-yanked` (HTML) and `"yanked": true` (PEP 691 JSON).
- **Distribution formats:** Supports `.whl`, `.tar.gz`, and `.zip` distributions (legacy `.egg` and `.exe` formats are rejected).
