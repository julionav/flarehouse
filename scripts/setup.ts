import { chmod, lstat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomSecret } from '../src/core/access'

async function ensurePrivateDir(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const st = await lstat(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Refusing to use non-directory or symlink path: ${dir}`)
  }
  await chmod(dir, 0o700)
}

async function ensurePrivateFile(file: string) {
  const st = await lstat(file)
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`Refusing to use symlink or non-regular secret file: ${file}`)
  }
  await chmod(file, 0o600)
}

async function createOnce(file: string, contents: string) {
  try {
    await writeFile(file, contents, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await ensurePrivateFile(file)
}

export async function setup(dir: string) {
  await ensurePrivateDir(dir)
  const file = join(dir, 'owner-token')
  await createOnce(file, 'owner_' + randomSecret() + '\n')
  return file
}

// Prepare an independent production key and unique resource names, without talking to Cloudflare.
export async function cloudflareSetup(dir = '.flarehouse') {
  await ensurePrivateDir(dir)
  const name = 'flarehouse-' + crypto.randomUUID().slice(0, 10)
  const deployPath = join(dir, 'deployment.json')
  const file = join(dir, 'cloudflare-secrets.json')
  if ((await Bun.file(deployPath).exists()) && !(await Bun.file(file).exists())) {
    throw new Error(
      'Missing production secrets. Restore cloudflare-secrets.json or deliberately rotate the owner token.',
    )
  }
  await createOnce(
    file,
    JSON.stringify({ FLAREHOUSE_OWNER_TOKEN: 'owner_' + randomSecret() }, null, 2) + '\n',
  )
  await createOnce(deployPath, JSON.stringify({ worker: name, bucket: name + '-private' }, null, 2) + '\n')
  return (await Bun.file(deployPath).json()) as { worker: string; bucket: string }
}

if (import.meta.main) {
  if (process.argv.includes('--cloudflare')) {
    const plan = await cloudflareSetup()
    console.log('Prepared local configuration for ' + plan.worker + '. No remote changes.')
    console.log('Read docs/self-host.md before creating the private R2 bucket named ' + plan.bucket + '.')
  } else {
    const file = await setup(process.env.FLAREHOUSE_DATA_DIR || '.flarehouse')
    console.log(
      'Local registry ready. The owner token is stored at ' + file + '. Keep it private. Run bun run dev.',
    )
  }
}
