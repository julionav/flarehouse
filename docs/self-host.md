# Self-host Flarehouse

One deployment belongs to one owner. You can run the registry locally without a Cloudflare account. Production uses one Worker, one dedicated private Standard R2 bucket, and Workers Static Assets. No private package feed or database service is required.

## Try it locally

Use Bun 1.4.4 or later and Node 22.12 or later.

```sh
git clone https://github.com/julionav/flarehouse.git
cd flarehouse
bun install --frozen-lockfile
bun run setup
bun run dev
```

Open http://127.0.0.1:8787/app/ and paste the owner token from the ignored file `.flarehouse/owner-token` using a local editor. Keep the value out of logs and screenshots. Use an access token for each client. The default local listener binds only to 127.0.0.1. Set `PORT` to change the port or `FLAREHOUSE_DATA_DIR` for a separate development database and key. The `FLAREHOUSE_OWNER_TOKEN` environment variable overrides the file. Local SQLite data persists between restarts and is unrelated to R2.

`bun run dev` builds the web assets once and watches the server. After frontend changes run `bun run build:web` and refresh. Use `bun run start` to serve a previous build. `bun run smoke generic npm mcp` and `bun run smoke:worker generic npm mcp` use their own disposable registries. Never set production credentials for tests.

## Upload limits

Flarehouse accepts up to **100,000,000 bytes (100 MB)** per request by default. The same ceiling applies to the files added in one publication, including generated sidecars, and to the assembled size of an OCI blob across all chunks. The total size of a repository or a multi-layer image can be larger. Streamed uploads count actual bytes even without a `Content-Length` header. Oversized requests fail with `413`.

| Setting                       | Local environment or Worker binding | Key in `.flarehouse/deployment.json` |   Default |
| ----------------------------- | ----------------------------------- | ------------------------------------ | --------: |
| Request and publication bytes | `FLAREHOUSE_MAX_UPLOAD_BYTES`       | `maxUploadBytes`                     | 100000000 |
| Unpacked archive bytes        | `FLAREHOUSE_MAX_UNPACKED_BYTES`     | `maxUnpackedBytes`                   |  67108864 |

Use positive integers in bytes. Omit a setting to use its default. Invalid values fail closed. The second setting limits the decompressed tar stream, including headers and padding, or the declared total of all ZIP entries. It does not affect raw generic files or OCI layers. Entry count, path, compression ratio, metadata and private MCP read limits apply separately. Raising either setting increases CPU, temporary storage and write exposure for publishers. Keep grants narrow.

For example, to test a larger budget on the local listener, restart with

```sh
FLAREHOUSE_MAX_UPLOAD_BYTES=200000000 FLAREHOUSE_MAX_UNPACKED_BYTES=160000000 bun run start
```

For Cloudflare, keep the existing worker and bucket names. Add `"maxUploadBytes": 200000000` and `"maxUnpackedBytes": 160000000` to the deployment JSON if appropriate. The deployment script converts these to Worker bindings. Run `bun run deploy --dry-run` to validate the configuration before a deployment.

**Check the actual HTTP size.** npm sends `4 × ceil(tarball bytes / 3)` base64 characters plus package metadata and JSON syntax. A 60 MiB compressed tarball already uses 80 MiB of base64. At the default it must also fit the 64 MiB unpacked limit. For PyPI, Cargo and NuGet allow for the additional form fields or framing. For OCI, splitting a blob into requests can satisfy a proxy's request limit, while the configured aggregate limit still applies.

[Cloudflare's request limit](https://developers.cloudflare.com/workers/platform/limits/) depends on the zone and can be lower than your configured value. Free and Pro zones allow 100 MB, Business 200 MB. Check the effective setting for your zone and any other proxies. Workers have 128 MB per isolate, shared by concurrent requests. Allow CPU and subrequest headroom for block storage and archive inspection. Local workerd can accept requests that a production zone would reject. See [measured examples](performance.md) and rehearse your actual sizes with disposable data.

## Prepare a Cloudflare deployment

Read [the security model](../SECURITY.md) and [Cloudflare pricing](https://developers.cloudflare.com/workers/platform/pricing/) first. R2 must be enabled on the target account. Workers Paid is recommended for publish CPU headroom. The worker does not require an R2 S3 API key.

1. Run `bun run setup --cloudflare`. It generates unique resource names in `.flarehouse/deployment.json` and a **separate** owner secret in `.flarehouse/cloudflare-secrets.json`. Repeating setup preserves them. Move a backup of both to a secret manager. Use a dedicated checkout when deploying multiple instances.
2. Review the names, run `bun run deploy --dry-run` and `bun run test`. The dry run bundles locally. Do not share the generated secrets file. Check your Cloudflare identity with `bun run wrangler whoami` and set `CLOUDFLARE_ACCOUNT_ID` explicitly. Use your own least-privilege Workers deployment credentials, separate from Flarehouse package tokens. The deployment account needs access to the Worker and its R2 binding. R2 management requires additional rights.
3. After confirming the account and expected costs, create a new private bucket with the exact name from the deployment file. In the dashboard leave both public development access and public custom domains **off**. Alternatively use the following command in this checkout.

```sh
bun run wrangler r2 bucket create "$(bun -p 'require("./.flarehouse/deployment.json").bucket')"
```

4. Add [R2 lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) scoped only to the prefixes `sessions/` and `uploads/` to expire those objects after two days. Logical session expiry is eight hours. Uploads expire after 24 hours. Never automatically expire `packages/`, `tokens/` or `blobs/`.
5. Run `bun run deploy`. This builds and deploys the Worker with the private bucket and owner secret together using [Wrangler's secrets file support](https://developers.cloudflare.com/workers/configuration/secrets/). It does not upload your local packages. Keep the printed HTTPS origin. Optionally add `"origin": "https://your-worker.example"` in the deployment file to pin the canonical hostname, then redeploy. Configure DNS separately if using a custom domain. Host the Worker on the domain, never the bucket.
6. Check `/healthz` and `/app/` over HTTPS. A request without credentials to `/api/packages`, `/npm/-/ping` or `/mcp` must fail. Sign in using the production owner secret, issue a limited read token and test it against a known package. Revoke the token and verify that repeating the download fails even when the edge has served the bytes before. Confirm there are no zone cache rules that bypass Worker authorization. Configure spending alerts and rate limits before sharing access.

## Recovery

Record the last known good source revision and the Worker version. Keep encrypted, access-controlled backups of the bucket outside the live deployment. Pause writers for a consistent snapshot. Test a restore into a fresh private bucket, verifying artifact digests and package-to-file mappings first. Exclude sessions and unfinished uploads and issue fresh credentials. Set a new random lowercase `epoch` in deployment.json whenever changing backing buckets or restoring to an earlier snapshot. Purge old cache entries. Avoid restoring revoked tokens. Re-enable writes only after the authorization and download checks pass.

Before a rollback, verify that the selected build understands all stored file layouts. Files created by the original single-object build remain readable. Finish or cancel active OCI upload sessions before upgrading. An unfinished session from the previous layout must be started again. Preserve completed images and their package records. Builds predating block storage cannot serve new files that have a `blocks` manifest. Finish pending OCI uploads before switching from the old session layout, or restart those uploads. Roll back to a compatible revision with the current bindings and secrets. A Worker rollback alone does not roll back storage. For owner rotation, replace the production secret in your secret manager and the local ignored file, then redeploy. Owner rotation invalidates web sessions. Revoke compromised API tokens separately. Local development rotation requires restarting the server.
