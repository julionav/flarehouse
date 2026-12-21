import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync, zipSync } from 'fflate'
import { hex } from '../../src/core/http'
import { smokeEnv, redact } from './env'

const encoder = new TextEncoder()

async function runCmd(
  cmd: string[],
  options: { cwd: string; env: Record<string, string>; expectFailure?: boolean },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: {
      ...options.env,
      ...(cmd[1] === 'publish' ? { UV_PUBLISH_TOKEN: token } : {}),
      ...(cmd[1] === 'pip' ? { UV_DEFAULT_INDEX: authedSimpleUrl } : {}),
      ...(cmd[2] === 'pip' ? { PIP_INDEX_URL: authedSimpleUrl } : {}),
    },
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

function buildTar(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const blocks: Uint8Array[] = []
  for (const { name, data } of entries) {
    const header = new Uint8Array(512)
    header.set(encoder.encode(name).subarray(0, 100), 0)
    header.set(encoder.encode('0000644\0'), 100)
    header.set(encoder.encode('0000000\0'), 108)
    header.set(encoder.encode('0000000\0'), 116)
    header.set(encoder.encode(`${data.byteLength.toString(8).padStart(11, '0')}\0`), 124)
    header.set(encoder.encode('00000000000\0'), 136)
    header.fill(0x20, 148, 156)
    header[156] = 0x30
    header.set(encoder.encode('ustar\0'), 257)
    header.set(encoder.encode('00'), 263)
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.set(encoder.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148)
    blocks.push(header, data)
    const pad = (512 - (data.byteLength % 512)) % 512
    if (pad > 0) blocks.push(new Uint8Array(pad))
  }
  blocks.push(new Uint8Array(1024))
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const b of blocks) {
    out.set(b, off)
    off += b.byteLength
  }
  return out
}

async function sha256Base64Url(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>)
  let binary = ''
  for (const b of new Uint8Array(digest)) binary += String.fromCharCode(b)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

async function buildDistributions(pkgName: string, modName: string, version: string, value: string) {
  const initPy = encoder.encode(`VALUE = "${value}"\n`)
  const metadata = encoder.encode(
    [
      'Metadata-Version: 2.1',
      `Name: ${pkgName}`,
      `Version: ${version}`,
      'Summary: Flarehouse PyPI smoke fixture',
      'Requires-Python: >=3.9',
      '',
    ].join('\n'),
  )
  const wheelMeta = encoder.encode(
    [
      'Wheel-Version: 1.0',
      'Generator: flarehouse-smoke',
      'Root-Is-Purelib: true',
      'Tag: py3-none-any',
      '',
    ].join('\n'),
  )

  const distInfo = `${modName}-${version}.dist-info`
  const wheelEntries: Array<[string, Uint8Array]> = [
    [`${modName}/__init__.py`, initPy],
    [`${distInfo}/METADATA`, metadata],
    [`${distInfo}/WHEEL`, wheelMeta],
  ]
  const recordLines = await Promise.all(
    wheelEntries.map(
      async ([path, data]) => `${path},sha256=${await sha256Base64Url(data)},${data.byteLength}`,
    ),
  )
  recordLines.push(`${distInfo}/RECORD,,`)
  const zipInput: Record<string, Uint8Array> = Object.fromEntries(wheelEntries)
  zipInput[`${distInfo}/RECORD`] = encoder.encode(`${recordLines.join('\n')}\n`)
  const wheelBytes = new Uint8Array(zipSync(zipInput))

  const root = `${modName}-${version}`
  const pyproject = encoder.encode(
    `[build-system]\nrequires = []\n[project]\nname = "${pkgName}"\nversion = "${version}"\nrequires-python = ">=3.9"\n`,
  )
  const sdistBytes = new Uint8Array(
    gzipSync(
      buildTar([
        { name: `${root}/PKG-INFO`, data: metadata },
        { name: `${root}/pyproject.toml`, data: pyproject },
        { name: `${root}/${modName}/__init__.py`, data: initPy },
      ]),
    ),
  )

  return { wheelBytes, sdistBytes, metadataBytes: metadata }
}

const { origin, token } = smokeEnv()
const parsedOrigin = new URL(origin)
const authedSimpleUrl = `${parsedOrigin.protocol}//__token__:${encodeURIComponent(token)}@${parsedOrigin.host}/pypi/simple/`
const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const pkgName = `flarehouse-smoke-${runId}`
const modName = pkgName.replaceAll('-', '_')

const dir = await mkdtemp(join(tmpdir(), 'flarehouse-pypi-smoke-'))
try {
  const homeDir = join(dir, 'home')
  const distDir = join(dir, 'dist')
  const uvCacheDir = join(dir, 'uv-cache')
  const pipCacheDir = join(dir, 'pip-cache')
  const uvVenvDir = join(dir, 'venv-uv')
  const pipTargetDir = join(dir, 'pip-target')

  const [dist1, dist2, tampered1] = await Promise.all([
    buildDistributions(pkgName, modName, '0.1.0', 'flarehouse-pypi-0.1.0'),
    buildDistributions(pkgName, modName, '0.2.0', 'flarehouse-pypi-0.2.0'),
    buildDistributions(pkgName, modName, '0.1.0', 'tampered-0.1.0'),
    mkdir(homeDir, { recursive: true }),
    mkdir(distDir, { recursive: true }),
    mkdir(uvCacheDir, { recursive: true }),
    mkdir(pipCacheDir, { recursive: true }),
    mkdir(pipTargetDir, { recursive: true }),
  ])

  const wheel1 = join(distDir, `${modName}-0.1.0-py3-none-any.whl`)
  const sdist1 = join(distDir, `${modName}-0.1.0.tar.gz`)
  await Promise.all([writeFile(wheel1, dist1.wheelBytes), writeFile(sdist1, dist1.sdistBytes)])

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    TMPDIR: dir,
    UV_CACHE_DIR: uvCacheDir,
    UV_NO_CONFIG: '1',
    PIP_CACHE_DIR: pipCacheDir,
    PIP_CONFIG_FILE: '/dev/null',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_NO_INPUT: '1',
  }

  // 1. Multi-file release upload (wheel + sdist) via real `uv publish`
  await runCmd(['uv', 'publish', '--no-cache', '--publish-url', `${origin}/pypi/legacy/`, wheel1, sdist1], {
    cwd: dir,
    env,
  })

  // 2. Run --check-url skip, twine-compatible 0.2.0 upload, and tampered 409 check concurrently
  await Promise.all([
    runCmd(
      [
        'uv',
        'publish',
        '--no-cache',
        '--publish-url',
        `${origin}/pypi/legacy/`,
        '--check-url',
        `${origin}/pypi/simple/`,
        wheel1,
      ],
      { cwd: dir, env },
    ),
    (async () => {
      const legacyForm = new FormData()
      legacyForm.set(':action', 'file_upload')
      legacyForm.set('protocol_version', '1')
      legacyForm.set('name', pkgName.toUpperCase().replaceAll('-', '_'))
      legacyForm.set('version', '0.2.0')
      legacyForm.set('sha256_digest', await hex('SHA-256', dist2.wheelBytes))
      legacyForm.set('content', new File([dist2.wheelBytes], `${modName}-0.2.0-py3-none-any.whl`))
      const res = await fetch(`${origin}/pypi/legacy/`, {
        method: 'POST',
        headers: { authorization: `Basic ${btoa(`__token__:${token}`)}` },
        body: legacyForm,
      })
      assert.equal(res.status, 200, await res.text())
    })(),
    (async () => {
      const tamperedForm = new FormData()
      tamperedForm.set(':action', 'file_upload')
      tamperedForm.set('protocol_version', '1')
      tamperedForm.set('name', pkgName)
      tamperedForm.set('version', '0.1.0')
      tamperedForm.set('sha256_digest', await hex('SHA-256', tampered1.wheelBytes))
      tamperedForm.set('content', new File([tampered1.wheelBytes], `${modName}-0.1.0-py3-none-any.whl`))
      const res = await fetch(`${origin}/pypi/legacy/`, {
        method: 'POST',
        headers: { authorization: `Basic ${btoa(`__token__:${token}`)}` },
        body: tamperedForm,
      })
      assert.equal(res.status, 409, await res.text())
    })(),
  ])

  // 3. Verify PEP 691 JSON, PEP 658/714 core-metadata sidecar, AND run uv + pip installs in parallel
  const expectedMetaSha = await hex('SHA-256', dist1.metadataBytes)
  await Promise.all([
    (async () => {
      const simpleJsonRes = await fetch(`${origin}/pypi/simple/${pkgName}/`, {
        headers: {
          accept: 'application/vnd.pypi.simple.v1+json',
          authorization: `Bearer ${token}`,
        },
      })
      assert.equal(simpleJsonRes.status, 200)
      const simpleJson = (await simpleJsonRes.json()) as {
        name: string
        files: Array<{
          filename: string
          'core-metadata'?: { sha256: string }
          'requires-python'?: string
        }>
      }
      assert.equal(simpleJson.name, pkgName)
      assert.deepEqual(
        simpleJson.files.map((f) => f.filename),
        [`${modName}-0.1.0-py3-none-any.whl`, `${modName}-0.1.0.tar.gz`, `${modName}-0.2.0-py3-none-any.whl`],
      )
      assert.equal(simpleJson.files[0]['core-metadata']?.sha256, expectedMetaSha)
      assert.equal(simpleJson.files[2]['requires-python'], '>=3.9')

      const metaRes = await fetch(
        `${origin}/pypi/packages/${pkgName}/0.1.0/${modName}-0.1.0-py3-none-any.whl.metadata`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      assert.equal(metaRes.status, 200)
      assert.equal(await hex('SHA-256', new Uint8Array(await metaRes.arrayBuffer())), expectedMetaSha)
    })(),
    (async () => {
      await runCmd(['uv', 'venv', '--python', 'python3', '--no-python-downloads', uvVenvDir], {
        cwd: dir,
        env,
      })
      const uvPython = join(uvVenvDir, 'bin', 'python')
      await runCmd(
        ['uv', 'pip', 'install', '--python', uvPython, '--no-cache', '--no-deps', `${pkgName}==0.1.0`],
        { cwd: dir, env },
      )
      const uvCheck = await runCmd([uvPython, '-c', `import ${modName}; print(${modName}.VALUE)`], {
        cwd: dir,
        env,
      })
      assert.equal(uvCheck.stdout.trim(), 'flarehouse-pypi-0.1.0')
    })(),
    (async () => {
      await runCmd(
        [
          'python3',
          '-m',
          'pip',
          'install',
          '--no-cache-dir',
          '--no-deps',
          '--target',
          pipTargetDir,
          '--trusted-host',
          parsedOrigin.hostname,
          `${pkgName}==0.2.0`,
        ],
        { cwd: dir, env },
      )
      const pipCheck = await runCmd(
        [
          'python3',
          '-I',
          '-c',
          `import sys; sys.path.insert(0, ${JSON.stringify(pipTargetDir)}); import ${modName}; print(${modName}.VALUE)`,
        ],
        { cwd: dir, env },
      )
      assert.equal(pipCheck.stdout.trim(), 'flarehouse-pypi-0.2.0')
    })(),
  ])

  process.stdout.write(
    `PyPI native uv publish, legacy upload, PEP 658 metadata, uv pip install and pip install passed (${pkgName})\n`,
  )
} finally {
  await rm(dir, { recursive: true, force: true })
}
