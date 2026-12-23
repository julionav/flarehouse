import { lstat, rm, writeFile } from 'node:fs/promises'
import { Option, Schema } from 'effect'

const production = '.flarehouse/deployment.json'
const secrets = '.flarehouse/cloudflare-secrets.json'
const flags = process.argv.slice(2)
if (flags.length > 1 || (flags.length && flags[0] !== '--dry-run'))
  throw new Error('Usage: bun run deploy [--dry-run]')
const dryRun = flags[0] === '--dry-run'
if (!(await Bun.file(production).exists()) || !(await Bun.file(secrets).exists())) {
  throw new Error('Run bun run setup --cloudflare and review docs/self-host.md first.')
}
const secretStat = await lstat(secrets)
if (!secretStat.isFile() || secretStat.isSymbolicLink() || (secretStat.mode & 0o077) !== 0) {
  throw new Error('Production secrets file must be a regular non-symlink file with 0600 permissions.')
}

const name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/))
const limit = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)))
const parsed = Schema.decodeUnknownOption(
  Schema.Struct({
    worker: name,
    bucket: name,
    origin: Schema.optionalKey(Schema.String),
    epoch: Schema.optionalKey(name),
    maxUploadBytes: limit,
    maxUnpackedBytes: limit,
  }),
)(await Bun.file(production).json(), { onExcessProperty: 'error' })
if (Option.isNone(parsed))
  throw new Error(
    'Invalid deployment.json. Check the resource names, origin, epoch and positive integer byte limits.',
  )
const { worker, bucket, origin, epoch, maxUploadBytes, maxUnpackedBytes } = parsed.value
if (!dryRun && !origin) {
  throw new Error('Set canonical HTTPS origin in .flarehouse/deployment.json before deploying.')
}
if (origin && (new URL(origin).origin !== origin || !origin.startsWith('https://')))
  throw new Error('Set origin to an HTTPS origin without a trailing slash.')
const secret = await Bun.file(secrets).json()
if (
  typeof secret?.FLAREHOUSE_OWNER_TOKEN !== 'string' ||
  !/^[!-~]{32,512}$/.test(secret.FLAREHOUSE_OWNER_TOKEN) ||
  Object.keys(secret).length !== 1
)
  throw new Error('Invalid production secrets file.')
if (!dryRun && !/^[a-f0-9]{32}$/.test(process.env.CLOUDFLARE_ACCOUNT_ID || ''))
  throw new Error('Set CLOUDFLARE_ACCOUNT_ID to an explicitly selected account.')

const base = Bun.JSONC.parse(await Bun.file('wrangler.jsonc').text())
if (!base || typeof base !== 'object' || Array.isArray(base)) throw new Error('Invalid wrangler.jsonc.')
const config = {
  ...base,
  name: worker,
  ...(origin ? { workers_dev: false } : {}),
  r2_buckets: [{ binding: 'BUCKET', bucket_name: bucket }],
  vars: {
    ...(maxUnpackedBytes ? { FLAREHOUSE_MAX_UNPACKED_BYTES: String(maxUnpackedBytes) } : {}),
    FLAREHOUSE_CACHE_EPOCH: epoch ?? worker,
    ...(maxUploadBytes ? { FLAREHOUSE_MAX_UPLOAD_BYTES: String(maxUploadBytes) } : {}),
    ...(origin ? { FLAREHOUSE_ORIGIN: origin } : {}),
  },
}
const file = 'wrangler.generated-' + crypto.randomUUID() + '.json'
await writeFile(file, JSON.stringify(config, null, 2), { flag: 'wx', mode: 0o600 })
try {
  console.log((dryRun ? 'Checking ' : 'Deploying ') + worker + ' with private bucket ' + bucket)
  const args = ['deploy', '--config', file, '--secrets-file', secrets]
  if (dryRun) args.push('--dry-run')
  const proc = Bun.spawn(['./node_modules/.bin/wrangler', ...args], {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  process.exitCode = await proc.exited
} finally {
  await rm(file, { force: true })
}
