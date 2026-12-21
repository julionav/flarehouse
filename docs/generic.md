# Generic release files

Use `/generic/<name>/<version>/<filename>` for files without a dedicated package protocol. Encode the entire package name as one URL component. The grant name for `tools%2Fcli` is `tools/cli`. A version or filename is a single path segment. The [configurable upload budget](self-host.md#upload-limits) defaults to 100 MB per file. Large files use immutable blocks and support ranges spanning block boundaries.

```sh
url='https://registry.example.com/generic/tools%2Fcli/1.2.0/cli.tar.gz'
printf 'Authorization: Bearer %s\n' "$FLAREHOUSE_TOKEN" |
  curl --fail --silent --show-error --header @- --upload-file ./cli.tar.gz "$url"
```

The PUT requires `publish`. It returns `201` with a file description containing the server-computed digest. Uploading the same bytes is idempotent. A different file can be added to this version, while replacing a previously uploaded file returns `409`.

Use a separate `read` token to list `GET /generic/` or fetch a package record via `GET /generic/tools%2Fcli`. Download with GET, check the full response headers with HEAD, or use a single byte range. For example, in a clean directory

```sh
printf 'Authorization: Bearer %s\n' "$FLAREHOUSE_TOKEN" |
  curl --fail --silent --show-error --header @- \
    --no-clobber --output ./download.tar.gz "$url"
shasum -a 256 ./download.tar.gz
```

Compare with a digest received through a trusted channel. A registry-provided checksum alone cannot authenticate the publisher. Yanking flags the release in its metadata and leaves the file downloadable. The generic endpoint does not unpack or run the file.

Run `bun run smoke generic` to verify immutable writes, exact bytes, ranged reads and anonymous denial.
