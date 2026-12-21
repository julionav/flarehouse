# NuGet v3 Protocol

Flarehouse implements a private, immutable NuGet v3 package source mounted at `/nuget`.

## Endpoints

| Endpoint                                                                              | Method        | Purpose                                                      | Permission                |
| ------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------ | ------------------------- |
| `/nuget/index.json` (or `/nuget/v3/index.json`)                                       | `GET`, `HEAD` | NuGet v3 service index                                       | Any valid token           |
| `/nuget/v3-flatcontainer/{id-lower}/index.json`                                       | `GET`, `HEAD` | Sorted normalized version list                               | `read` on `{id-lower}`    |
| `/nuget/v3-flatcontainer/{id-lower}/{version-lower}/{id-lower}.{version-lower}.nupkg` | `GET`, `HEAD` | Download immutable `.nupkg`                                  | `read` on `{id-lower}`    |
| `/nuget/v3-flatcontainer/{id-lower}/{version-lower}/{id-lower}.nuspec`                | `GET`, `HEAD` | Download extracted `.nuspec`                                 | `read` on `{id-lower}`    |
| `/nuget/v3/registration/{id-lower}/index.json`                                        | `GET`, `HEAD` | Registration index with dependency groups and `listed` state | `read` on `{id-lower}`    |
| `/nuget/v3/registration/{id-lower}/{version-lower}.json`                              | `GET`, `HEAD` | Registration leaf for a version                              | `read` on `{id-lower}`    |
| `/nuget/query`                                                                        | `GET`, `HEAD` | Search query service (`q`, `skip`, `take`, `prerelease`)     | Read-filtered by grants   |
| `/nuget/api/v2/package` (or `/nuget/`)                                                | `PUT`         | Publish a `.nupkg` (multipart or raw binary)                 | `publish` on `{id-lower}` |
| `/nuget/api/v2/package/{id}/{version}`                                                | `DELETE`      | Unlist (yank) a version without deleting bytes               | `manage` on `{id-lower}`  |
| `/nuget/api/v2/package/{id}/{version}`                                                | `POST`        | Relist (unyank) a version                                    | `manage` on `{id-lower}`  |

## Canonical Naming and Grants

NuGet package IDs are case-insensitive and stored in canonical lowercase (for example, `MyOrg.Core` is canonicalized to `myorg.core`). Versions are normalized per NuGet SemVer 2.0 rules (leading zeros removed, trailing `.0` fourth segment dropped, build metadata stripped, lowercased for flat-container paths).

Example scoped token grants:

- Exact package read: `{ "format": "nuget", "pattern": "myorg.core", "actions": ["read"] }`
- All NuGet packages publish: `{ "format": "nuget", "pattern": "*", "actions": ["publish"] }`

## Authentication

Flarehouse accepts opaque API tokens via:

- `X-NuGet-ApiKey: <token>` (used by `dotnet nuget push --api-key`)
- HTTP Basic authentication with any username and `<token>` as password (used by `nuget.config` `<packageSourceCredentials>`)
- `Authorization: Bearer <token>`

## Client Configuration (`dotnet`)

Set `FLAREHOUSE_TOKEN` through your secret manager. This project-local `nuget.config` restricts resolution to Flarehouse.

```xml
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources>
    <clear />
    <add key="flarehouse" value="https://registry.example/nuget/index.json" />
  </packageSources>
  <packageSourceCredentials>
    <flarehouse>
      <add key="Username" value="flarehouse" />
      <add key="ClearTextPassword" value="%FLAREHOUSE_TOKEN%" />
    </flarehouse>
  </packageSourceCredentials>
</configuration>
```

For local HTTP testing on .NET 9+, add `allowInsecureConnections="true"` on the `<add key="flarehouse" ... />` source element.

Publish and restore:

```sh
dotnet pack -c Release
dotnet nuget push bin/Release/*.nupkg --source flarehouse
dotnet restore --configfile nuget.config
```

## Security and Limits

- Immutable releases: pushing an existing normalized version returns `409 Conflict` (`dotnet nuget push --skip-duplicate` handles this cleanly). Unlisting sets `listed: false` while preserving exact-version downloads.
- The [upload budget](self-host.md#upload-limits) defaults to 100 MB per request and publication, including generated sidecars. The `.nuspec` limit is 512 KiB.
- Archive bomb protection: ZIP central directory is inspected before decompression (entry count, total uncompressed size, compression ratio, encrypted/ZIP64 rejection, path traversal rejection), and `.nuspec` inflation is streamed with a hard byte cap and CRC-32 verification.
- XML safety: DTDs (`<!DOCTYPE`), entity declarations (`<!ENTITY`), and unknown named entities are rejected outright.

## Smoke Test

Run the isolated `dotnet` roundtrip test (packs and pushes two dependent libraries, clears caches, restores transitively from Flarehouse, runs the consumer, and tests unlist/relist):

```sh
bun run smoke nuget
```
