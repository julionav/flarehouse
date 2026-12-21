import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { smokeEnv, redact } from './env'

async function runCmd(
  cmd: string[],
  options: { cwd: string; env: Record<string, string>; expectFailure?: boolean },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text().then(redact),
    new Response(proc.stderr).text().then(redact),
    proc.exited,
  ])
  if (options.expectFailure) {
    assert.notEqual(exitCode, 0, `Expected failure for ${cmd.join(' ')}, got exit 0:\n${stdout}`)
  } else {
    assert.equal(
      exitCode,
      0,
      `Command failed (${exitCode}): ${cmd.join(' ')}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    )
  }
  return { stdout, stderr, exitCode }
}

const { origin, token } = smokeEnv()
const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const crateName = `flarehouse-smoke-${runId}`
const crateIdent = crateName.replaceAll('-', '_')

const dir = await mkdtemp(join(tmpdir(), 'flarehouse-cargo-smoke-'))
try {
  const homeDir = join(dir, 'home')
  const cargoHome = join(dir, 'cargo-home')
  const targetDir = join(dir, 'target')
  const libDir = join(dir, 'lib-crate')
  const consumerDir = join(dir, 'consumer-crate')

  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(cargoHome, { recursive: true }),
    mkdir(join(libDir, 'src'), { recursive: true }),
    mkdir(join(consumerDir, 'src'), { recursive: true }),
  ])

  const makeLibCargoToml = (version: string) =>
    [
      '[package]',
      `name = "${crateName}"`,
      `version = "${version}"`,
      'edition = "2021"',
      'description = "Flarehouse cargo smoke fixture"',
      'license = "MIT"',
      'publish = ["flarehouse"]',
      '',
    ].join('\n')

  await Promise.all([
    writeFile(
      join(cargoHome, 'config.toml'),
      [
        '[registries.flarehouse]',
        `index = "sparse+${origin}/cargo/"`,
        '',
        '[registry]',
        'global-credential-providers = ["cargo:token"]',
        '',
      ].join('\n'),
    ),
    writeFile(join(libDir, 'Cargo.toml'), makeLibCargoToml('0.1.0')),
    writeFile(
      join(libDir, 'src', 'lib.rs'),
      'pub fn greet() -> &\'static str { "flarehouse-cargo-0.1.0" }\n',
    ),
    writeFile(
      join(consumerDir, 'Cargo.toml'),
      [
        '[package]',
        'name = "flarehouse-smoke-consumer"',
        'version = "0.1.0"',
        'edition = "2021"',
        '',
        '[dependencies]',
        `${crateName} = { version = "=0.2.0", registry = "flarehouse" }`,
        '',
      ].join('\n'),
    ),
    writeFile(
      join(consumerDir, 'src', 'main.rs'),
      [
        'fn main() {',
        `    let msg = ${crateIdent}::greet();`,
        '    assert_eq!(msg, "flarehouse-cargo-0.2.0");',
        '    println!("{msg}");',
        '}',
        '',
      ].join('\n'),
    ),
  ])

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    TMPDIR: dir,
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), '.rustup'),
    CARGO_HOME: cargoHome,
    CARGO_TARGET_DIR: targetDir,
    CARGO_REGISTRIES_FLAREHOUSE_TOKEN: token,
    CARGO_PROFILE_DEV_DEBUG: '0',
    CARGO_INCREMENTAL: '0',
    CARGO_TERM_COLOR: 'never',
  }

  // 1. Publish v0.1.0 (full Cargo verification build) + check config.json ETag/304
  await runCmd(['cargo', 'publish', '--registry', 'flarehouse', '--allow-dirty'], { cwd: libDir, env })

  const cfgRes = await fetch(`${origin}/cargo/config.json`, { headers: { authorization: token } })
  assert.equal(cfgRes.status, 200)
  const cfgEtag = cfgRes.headers.get('etag')
  assert.ok(cfgEtag, 'Expected ETag on /cargo/config.json')
  const cfgCached = await fetch(`${origin}/cargo/config.json`, {
    headers: { authorization: token, 'if-none-match': cfgEtag },
  })
  assert.equal(cfgCached.status, 304)

  // 2. Verify immutability: tampered re-publish of 0.1.0 rejected with 409
  await writeFile(join(libDir, 'src', 'lib.rs'), 'pub fn greet() -> &\'static str { "tampered-0.1.0" }\n')
  const dup = await runCmd(['cargo', 'publish', '--registry', 'flarehouse', '--allow-dirty', '--no-verify'], {
    cwd: libDir,
    env,
    expectFailure: true,
  })
  assert.match(dup.stderr + dup.stdout, /immutable|409|already/i)

  // 3. Publish v0.2.0
  await Promise.all([
    writeFile(join(libDir, 'Cargo.toml'), makeLibCargoToml('0.2.0')),
    writeFile(
      join(libDir, 'src', 'lib.rs'),
      'pub fn greet() -> &\'static str { "flarehouse-cargo-0.2.0" }\n',
    ),
  ])
  await runCmd(['cargo', 'publish', '--registry', 'flarehouse', '--allow-dirty', '--no-verify'], {
    cwd: libDir,
    env,
  })

  // 4. Run consumer compile+execute, search, and yank/unyank checks in parallel
  const indexUrl = `${origin}/cargo/${crateName.slice(0, 2)}/${crateName.slice(2, 4)}/${crateName}`
  await Promise.all([
    runCmd(['cargo', 'run', '--quiet'], { cwd: consumerDir, env }).then((runOut) => {
      assert.equal(runOut.stdout.trim(), 'flarehouse-cargo-0.2.0')
    }),
    runCmd(['cargo', 'search', '--registry', 'flarehouse', crateName], { cwd: dir, env }).then(
      (searchOut) => {
        assert.ok(searchOut.stdout.includes(crateName), `Expected ${crateName} in search output`)
        assert.ok(searchOut.stdout.includes('0.2.0'), 'Expected 0.2.0 in search output')
      },
    ),
    (async () => {
      await runCmd(['cargo', 'yank', '--registry', 'flarehouse', '--version', '0.1.0', crateName], {
        cwd: dir,
        env,
      })
      const afterYankRes = await fetch(indexUrl, { headers: { authorization: token } })
      assert.equal(afterYankRes.status, 200)
      const yankedLines = (await afterYankRes.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { vers: string; yanked: boolean })
      assert.equal(yankedLines.find((l) => l.vers === '0.1.0')?.yanked, true)
      assert.equal(yankedLines.find((l) => l.vers === '0.2.0')?.yanked, false)

      await runCmd(['cargo', 'yank', '--registry', 'flarehouse', '--undo', '--version', '0.1.0', crateName], {
        cwd: dir,
        env,
      })
      const afterUnyankRes = await fetch(indexUrl, { headers: { authorization: token } })
      assert.equal(afterUnyankRes.status, 200)
      const unyankedLines = (await afterUnyankRes.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { vers: string; yanked: boolean })
      assert.equal(unyankedLines.find((l) => l.vers === '0.1.0')?.yanked, false)
    })(),
  ])

  process.stdout.write(
    `Cargo native publish, sparse index, download, yank, unyank and search passed (${crateName})\n`,
  )
} finally {
  await rm(dir, { recursive: true, force: true })
}
