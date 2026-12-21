# Go modules

Use the [GOPROXY protocol](https://go.dev/ref/mod#goproxy-protocol) at `/go`. Flarehouse hosts private modules you upload. It never reads your VCS or proxies requests to a public index. The grant name is the case-sensitive module path, such as `example.com/team/Kit`. URLs use Go's escape rule, so `Kit` becomes `!kit`.

## Upload

Use a scoped `publish` token and a canonical version. Prepare the files produced by your release tooling for the module `example.com/team/kit`. The ZIP must contain entries rooted at `example.com/team/kit@v1.0.0/`. The root `go.mod` must identify this module, and the `.info` JSON must contain the exact `Version` and a valid RFC 3339 `Time`.

```sh
for ext in info mod zip; do
  printf 'Authorization: Bearer %s\n' "$FLAREHOUSE_TOKEN" |
    curl --fail --silent --show-error --header @- \
      --upload-file "v1.0.0.$ext" \
      "https://registry.example.com/go/example.com/team/kit/@v/v1.0.0.$ext" || break
done
```

Publication is by authenticated PUT. A ZIP containing a root `go.mod` stages those exact bytes as the `.mod` file too. Different bytes at an existing coordinate fail. Incomplete versions remain invisible to downloads, index listings, the console and MCP. Flarehouse rejects malformed paths, conflicting major versions, nested module or vendor content and unsafe ZIP entries. The file caps are 64 KiB for `.info`, 1 MiB for `.mod` and the [configured upload budget](self-host.md#upload-limits) for `.zip` (100 MB by default, including the generated `.mod` sidecar in the publication budget).

## Download

Use HTTPS and [Go's private-proxy credentials](https://go.dev/ref/mod#private-module-proxy-auth). Store a host-specific entry in a protected `.netrc` (mode 600) with login `flarehouse` and a read token as password. Use a dedicated registry hostname. The host entry applies across paths. Do not put the token into a shell command or a committed URL.

```sh
GOPROXY=https://registry.example.com/go GONOPROXY=none \
  GONOSUMDB=example.com/team go mod download example.com/team/kit@v1.0.0
```

This example uses only Flarehouse for resolution. It excludes only the private prefix from public checksum queries. For mixed public and private dependencies, plan a separate trusted routing strategy before enabling fallbacks. A public fallback can disclose private module paths. Keep `go.sum` under source control.

`GET` and `HEAD` support `/@v/list`, `/@latest` and individual `.info`, `.mod` and `.zip` files. Yanking removes a version from discovery and leaves exact files accessible. The adapter does not resolve VCS revisions, generate module archives or run a checksum database.

`bun run smoke go` uploads an isolated module, checks discovery, invokes the native Go client and verifies the installed source and module checksum. The loopback test uses a restricted Basic-auth relay because the Go client withholds netrc credentials on plain HTTP. Verify the actual TLS hostname and credentials in staging.
