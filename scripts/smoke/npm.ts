import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { smokeEnv, redact } from './env'

interface StepTiming {
  readonly step: string
  readonly ms: number
}

async function runCmd(
  cmd: readonly string[],
  options: {
    readonly cwd: string
    readonly env: Record<string, string>
    readonly expectFailure?: boolean
  },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn([...cmd], {
    cwd: options.cwd,
    env: options.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text().then(redact),
    new Response(proc.stderr).text().then(redact),
    proc.exited,
  ])

  if (options.expectFailure) {
    if (exitCode === 0) {
      throw new Error(`Expected command to fail but succeeded: ${cmd.join(' ')}\nstdout: ${stdout}`)
    }
  } else if (exitCode !== 0) {
    throw new Error(`Command failed (${exitCode}): ${cmd.join(' ')}\nstdout:\n${stdout}\nstderr:\n${stderr}`)
  }
  return { exitCode, stdout, stderr }
}

async function timed<T>(timings: StepTiming[], step: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now()
  const result = await fn()
  timings.push({ step, ms: Math.round((performance.now() - start) * 100) / 100 })
  return result
}

async function main(): Promise<void> {
  const { origin: baseUrl, token } = smokeEnv()
  const npmRegistryUrl = `${baseUrl}/npm`
  const registryHostPath = npmRegistryUrl.replace(/^https?:\/\//, '')
  const runId = `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`
  const scope = '@flarehouse-smoke'
  const scopedPkg = `${scope}/pkg-${runId}`
  const unscopedPkg = `flarehouse-smoke-app-${runId}`

  const workDir = mkdtempSync(join(tmpdir(), 'flarehouse-npm-smoke-'))
  const timings: StepTiming[] = []

  try {
    const homeDir = join(workDir, 'home')
    const npmCache = join(workDir, 'npm-cache')
    const bunCache = join(workDir, 'bun-cache')
    const npmrcPath = join(workDir, 'npmrc')
    const emptyGlobalNpmrc = join(workDir, 'empty-npmrc')
    const scopedDir = join(workDir, 'pkg-scoped')
    const unscopedDir = join(workDir, 'pkg-unscoped')
    const npmConsumerDir = join(workDir, 'consumer-npm')
    const bunConsumerDir = join(workDir, 'consumer-bun')

    for (const dir of [homeDir, npmCache, bunCache, scopedDir, unscopedDir, npmConsumerDir, bunConsumerDir]) {
      mkdirSync(dir, { recursive: true })
    }

    writeFileSync(emptyGlobalNpmrc, '')
    writeFileSync(
      npmrcPath,
      [
        `registry=${npmRegistryUrl}/`,
        `${scope}:registry=${npmRegistryUrl}/`,
        `//${registryHostPath}/:_authToken=${token}`,
        `//${registryHostPath}:_authToken=${token}`,
        'audit=false',
        'fund=false',
        'update-notifier=false',
      ].join('\n') + '\n',
      { mode: 0o600 },
    )

    const isolatedEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: homeDir,
      TMPDIR: workDir,
      npm_config_userconfig: npmrcPath,
      npm_config_globalconfig: emptyGlobalNpmrc,
      npm_config_cache: npmCache,
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      BUN_INSTALL_CACHE_DIR: bunCache,
      FLAREHOUSE_TOKEN: token,
    }

    // 1. npm ping & whoami
    await timed(timings, 'npm ping', async () => {
      await runCmd(['npm', 'ping', '--registry', `${npmRegistryUrl}/`], {
        cwd: workDir,
        env: isolatedEnv,
      })
    })

    const whoamiUser = await timed(timings, 'npm whoami', async () => {
      const res = await runCmd(['npm', 'whoami', '--registry', `${npmRegistryUrl}/`], {
        cwd: workDir,
        env: isolatedEnv,
      })
      const user = res.stdout.trim()
      if (!user || user.includes(token)) {
        throw new Error(`Unexpected whoami response: ${user}`)
      }
      return user
    })

    // 2. Publish scoped fixture 1.0.0
    mkdirSync(join(scopedDir, 'bin'), { recursive: true })
    writeFileSync(
      join(scopedDir, 'package.json'),
      JSON.stringify(
        {
          name: scopedPkg,
          version: '1.0.0',
          type: 'module',
          description: 'Flarehouse smoke scoped fixture',
          main: './index.js',
          bin: { 'flarehouse-smoke-bin': './bin/cli.js' },
          keywords: ['flarehouse', 'smoke'],
          license: 'UNLICENSED',
        },
        null,
        2,
      ) + '\n',
    )
    writeFileSync(
      join(scopedDir, 'index.js'),
      `export const pkgName = ${JSON.stringify(scopedPkg)}\nexport const pkgVersion = '1.0.0'\nexport function greet(x) { return \`hello:\${x}:1.0.0\` }\n`,
    )
    writeFileSync(
      join(scopedDir, 'bin/cli.js'),
      `#!/usr/bin/env node\nconsole.log('flarehouse-bin-1.0.0')\n`,
      {
        mode: 0o755,
      },
    )
    writeFileSync(join(scopedDir, 'README.md'), `# ${scopedPkg}\n\nSmoke fixture.\n`)

    await timed(timings, 'npm publish scoped@1.0.0', async () => {
      await runCmd(['npm', 'publish'], { cwd: scopedDir, env: isolatedEnv })
    })

    // 3. Verify idempotent retry (same bytes -> 2xx) and immutable 409 rejection (modified bytes)
    await timed(timings, 'npm publish idempotent retry (same bytes)', async () => {
      await runCmd(['npm', 'publish'], { cwd: scopedDir, env: isolatedEnv })
    })

    await timed(timings, 'npm publish duplicate mutated bytes rejected (409)', async () => {
      writeFileSync(
        join(scopedDir, 'index.js'),
        `export const pkgName = ${JSON.stringify(scopedPkg)}\nexport const pkgVersion = '1.0.0'\nexport function greet(x) { return \`tampered:\${x}:1.0.0\` }\n`,
      )
      const dup = await runCmd(['npm', 'publish'], {
        cwd: scopedDir,
        env: isolatedEnv,
        expectFailure: true,
      })
      if (!/409|immutable|already exists/i.test(dup.stderr + dup.stdout)) {
        throw new Error(`Expected 409/immutable on duplicate publish with changed bytes, got:\n${dup.stderr}`)
      }
    })

    // 3b. Publish 1.2.0 with real bun publish, then publish older patch 1.0.1 and verify latest stays 1.2.0
    writeFileSync(
      join(scopedDir, 'package.json'),
      JSON.stringify(
        {
          name: scopedPkg,
          version: '1.2.0',
          type: 'module',
          description: 'Flarehouse smoke scoped fixture (bun publish)',
          files: ['index.js', 'bin'],
          main: './index.js',
          bin: { 'flarehouse-smoke-bin': './bin/cli.js' },
          license: 'UNLICENSED',
        },
        null,
        2,
      ) + '\n',
    )
    writeFileSync(
      join(scopedDir, 'index.js'),
      `export const pkgName = ${JSON.stringify(scopedPkg)}\nexport const pkgVersion = '1.2.0'\nexport function greet(x) { return \`hello:\${x}:1.2.0\` }\n`,
    )
    writeFileSync(
      join(scopedDir, 'bunfig.toml'),
      `[install]\nregistry = { url = ${JSON.stringify(npmRegistryUrl)}, token = "$FLAREHOUSE_TOKEN" }\n\n[install.scopes]\n${JSON.stringify(scope)} = { url = ${JSON.stringify(npmRegistryUrl)}, token = "$FLAREHOUSE_TOKEN" }\n`,
      { mode: 0o600 },
    )
    await timed(timings, 'bun publish scoped@1.2.0', async () => {
      await runCmd(['bun', 'publish', '--registry', `${npmRegistryUrl}/`], {
        cwd: scopedDir,
        env: isolatedEnv,
      })
    })

    // Older maintenance patch 1.0.1 must NOT regress latest from 1.2.0
    writeFileSync(
      join(scopedDir, 'package.json'),
      JSON.stringify(
        {
          name: scopedPkg,
          version: '1.0.1',
          type: 'module',
          description: 'Flarehouse smoke scoped maintenance patch',
          main: './index.js',
          bin: { 'flarehouse-smoke-bin': './bin/cli.js' },
          license: 'UNLICENSED',
        },
        null,
        2,
      ) + '\n',
    )
    writeFileSync(
      join(scopedDir, 'index.js'),
      `export const pkgName = ${JSON.stringify(scopedPkg)}\nexport const pkgVersion = '1.0.1'\nexport function greet(x) { return \`hello:\${x}:1.0.1\` }\n`,
    )
    await timed(timings, 'npm publish older patch 1.0.1 (latest stays 1.2.0)', async () => {
      await runCmd(['npm', 'publish'], { cwd: scopedDir, env: isolatedEnv })
    })

    // 4. Publish prerelease 1.1.0-beta.1 with --tag beta (must preserve latest=1.0.0)
    writeFileSync(
      join(scopedDir, 'package.json'),
      JSON.stringify(
        {
          name: scopedPkg,
          version: '1.1.0-beta.1',
          type: 'module',
          description: 'Flarehouse smoke scoped fixture (beta)',
          main: './index.js',
          bin: { 'flarehouse-smoke-bin': './bin/cli.js' },
          license: 'UNLICENSED',
        },
        null,
        2,
      ) + '\n',
    )
    writeFileSync(
      join(scopedDir, 'index.js'),
      `export const pkgName = ${JSON.stringify(scopedPkg)}\nexport const pkgVersion = '1.1.0-beta.1'\nexport function greet(x) { return \`hello:\${x}:1.1.0-beta.1\` }\n`,
    )

    await timed(timings, 'npm publish scoped@1.1.0-beta.1 --tag beta', async () => {
      await runCmd(['npm', 'publish', '--tag', 'beta'], { cwd: scopedDir, env: isolatedEnv })
    })

    // 5. dist-tag ls / add / rm
    await timed(timings, 'npm dist-tag ls/add/rm', async () => {
      const ls1 = await runCmd(['npm', 'dist-tag', 'ls', scopedPkg], {
        cwd: workDir,
        env: isolatedEnv,
      })
      if (!ls1.stdout.includes('latest: 1.2.0') || !ls1.stdout.includes('beta: 1.1.0-beta.1')) {
        throw new Error(`Unexpected dist-tags:\n${ls1.stdout}`)
      }

      await runCmd(['npm', 'dist-tag', 'add', `${scopedPkg}@1.1.0-beta.1`, 'canary'], {
        cwd: workDir,
        env: isolatedEnv,
      })
      const ls2 = await runCmd(['npm', 'dist-tag', 'ls', scopedPkg], {
        cwd: workDir,
        env: isolatedEnv,
      })
      if (!ls2.stdout.includes('canary: 1.1.0-beta.1')) {
        throw new Error(`canary tag missing after add:\n${ls2.stdout}`)
      }

      await runCmd(['npm', 'dist-tag', 'rm', scopedPkg, 'canary'], {
        cwd: workDir,
        env: isolatedEnv,
      })
      const ls3 = await runCmd(['npm', 'dist-tag', 'ls', scopedPkg], {
        cwd: workDir,
        env: isolatedEnv,
      })
      if (ls3.stdout.includes('canary:')) {
        throw new Error(`canary tag still present after rm:\n${ls3.stdout}`)
      }
    })

    // 6. Publish unscoped package depending on scoped package
    writeFileSync(
      join(unscopedDir, 'package.json'),
      JSON.stringify(
        {
          name: unscopedPkg,
          version: '1.0.0',
          type: 'module',
          description: 'Flarehouse smoke unscoped fixture',
          main: './index.js',
          dependencies: { [scopedPkg]: '^1.0.0' },
          license: 'UNLICENSED',
        },
        null,
        2,
      ) + '\n',
    )
    writeFileSync(
      join(unscopedDir, 'index.js'),
      `import { greet } from ${JSON.stringify(scopedPkg)}\nexport function runApp(name) { return \`app(\${greet(name)})\` }\n`,
    )

    await timed(timings, 'npm publish unscoped@1.0.0', async () => {
      await runCmd(['npm', 'publish'], { cwd: unscopedDir, env: isolatedEnv })
    })

    // 7. Verify npm view full metadata
    await timed(timings, 'npm view scoped --json', async () => {
      const view = await runCmd(['npm', 'view', scopedPkg, '--json'], {
        cwd: workDir,
        env: isolatedEnv,
      })
      const meta = JSON.parse(view.stdout) as {
        name: string
        'dist-tags': Record<string, string>
        time: Record<string, string>
        dist: { integrity: string; shasum: string; tarball: string }
      }
      if (
        meta.name !== scopedPkg ||
        meta['dist-tags'].latest !== '1.2.0' ||
        meta['dist-tags'].beta !== '1.1.0-beta.1' ||
        !meta.time?.created ||
        !meta.time?.modified ||
        !meta.time?.['1.0.0'] ||
        !meta.time?.['1.2.0'] ||
        !meta.dist?.integrity?.startsWith('sha512-') ||
        meta.dist?.shasum?.length !== 40 ||
        !meta.dist?.tarball?.startsWith(`${npmRegistryUrl}/`)
      ) {
        throw new Error(`Invalid npm view metadata: ${view.stdout}`)
      }
    })

    // 7b. Verify HTTP ETag + 304 Not Modified on install-v1 packument
    await timed(timings, 'HTTP install-v1 ETag + 304', async () => {
      const url = `${npmRegistryUrl}/${scopedPkg.replace('/', '%2f')}`
      const r1 = await fetch(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
        },
      })
      if (r1.status !== 200) throw new Error(`Expected 200 for packument, got ${r1.status}`)
      const etag = r1.headers.get('etag')
      if (!etag) throw new Error('Missing ETag header on packument')
      const r2 = await fetch(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*',
          'if-none-match': etag,
        },
      })
      if (r2.status !== 304) throw new Error(`Expected 304 Not Modified, got ${r2.status}`)
    })

    // 8. Real npm install (unscoped + transitive scoped) + runtime verification
    writeFileSync(
      join(npmConsumerDir, 'package.json'),
      JSON.stringify(
        {
          name: 'smoke-consumer-npm',
          version: '0.0.0',
          private: true,
          type: 'module',
          dependencies: {
            [unscopedPkg]: '^1.0.0',
            [scopedPkg]: '^1.0.0',
          },
        },
        null,
        2,
      ) + '\n',
    )
    await timed(timings, 'npm install (scoped + unscoped)', async () => {
      await runCmd(['npm', 'install', '--no-audit', '--no-fund'], {
        cwd: npmConsumerDir,
        env: isolatedEnv,
      })
    })
    await timed(timings, 'verify npm installed modules + lockfile', async () => {
      const check = await runCmd(
        [
          'node',
          '--input-type=module',
          '-e',
          `import { runApp } from ${JSON.stringify(unscopedPkg)}; import { pkgVersion } from ${JSON.stringify(scopedPkg)}; console.log(runApp('npm') + '|' + pkgVersion)`,
        ],
        { cwd: npmConsumerDir, env: isolatedEnv },
      )
      if (check.stdout.trim() !== 'app(hello:npm:1.2.0)|1.2.0') {
        throw new Error(`Unexpected npm consumer output: ${check.stdout}`)
      }
      const lock = JSON.parse(readFileSync(join(npmConsumerDir, 'package-lock.json'), 'utf8')) as {
        packages: Record<string, { integrity?: string; resolved?: string }>
      }
      const scopedEntry = lock.packages[`node_modules/${scopedPkg}`]
      if (
        !scopedEntry?.integrity?.startsWith('sha512-') ||
        !scopedEntry.resolved?.startsWith(npmRegistryUrl)
      ) {
        throw new Error(`Invalid lockfile entry for ${scopedPkg}: ${JSON.stringify(scopedEntry)}`)
      }
    })

    // 9. Real bun install (using isolated bunfig.toml) + bun add @beta
    writeFileSync(
      join(bunConsumerDir, 'bunfig.toml'),
      [
        '[install]',
        `registry = { url = ${JSON.stringify(npmRegistryUrl)}, token = ${JSON.stringify(token)} }`,
        '',
        '[install.scopes]',
        `${JSON.stringify(scope)} = { url = ${JSON.stringify(npmRegistryUrl)}, token = ${JSON.stringify(token)} }`,
      ].join('\n') + '\n',
      { mode: 0o600 },
    )
    writeFileSync(
      join(bunConsumerDir, 'package.json'),
      JSON.stringify(
        {
          name: 'smoke-consumer-bun',
          version: '0.0.0',
          private: true,
          type: 'module',
          dependencies: {
            [unscopedPkg]: '^1.0.0',
            [scopedPkg]: '^1.0.0',
          },
        },
        null,
        2,
      ) + '\n',
    )
    await timed(timings, 'bun install (scoped + unscoped)', async () => {
      await runCmd(['bun', 'install', '--no-save'], {
        cwd: bunConsumerDir,
        env: isolatedEnv,
      })
    })
    await timed(timings, 'verify bun installed modules', async () => {
      const check = await runCmd(
        [
          'bun',
          '-e',
          `import { runApp } from ${JSON.stringify(unscopedPkg)}; import { pkgVersion } from ${JSON.stringify(scopedPkg)}; console.log(runApp('bun') + '|' + pkgVersion)`,
        ],
        { cwd: bunConsumerDir, env: isolatedEnv },
      )
      if (check.stdout.trim() !== 'app(hello:bun:1.2.0)|1.2.0') {
        throw new Error(`Unexpected bun consumer output: ${check.stdout}`)
      }
    })

    await timed(timings, 'bun add scoped@beta (dist-tag)', async () => {
      await runCmd(['bun', 'add', `${scopedPkg}@beta`], {
        cwd: bunConsumerDir,
        env: isolatedEnv,
      })
      const check = await runCmd(
        ['bun', '-e', `import { pkgVersion } from ${JSON.stringify(scopedPkg)}; console.log(pkgVersion)`],
        { cwd: bunConsumerDir, env: isolatedEnv },
      )
      if (check.stdout.trim() !== '1.1.0-beta.1') {
        throw new Error(`Expected 1.1.0-beta.1 after bun add @beta, got: ${check.stdout}`)
      }
    })

    const summary = {
      ok: true,
      mode: 'integrated',
      registry: npmRegistryUrl,
      actor: whoamiUser,
      packages: { scoped: scopedPkg, unscoped: unscopedPkg },
      timings,
      totalMs: Math.round(timings.reduce((acc, t) => acc + t.ms, 0) * 100) / 100,
    }
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

await main()
