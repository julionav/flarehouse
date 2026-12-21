import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { smokeEnv, redact, nativeTool } from './env'

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function runOras(
  orasBin: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input?: string },
): string {
  const result = spawnSync(orasBin, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (result.error) {
    throw new Error(`Failed to run ${orasBin}: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(
      `oras ${args.join(' ')} failed (exit ${result.status}):\nSTDOUT:\n${redact(result.stdout)}\nSTDERR:\n${redact(result.stderr)}`,
    )
  }
  return result.stdout
}

async function verifyResumableAndDockerManifest(baseUrl: string, token: string, repo: string): Promise<void> {
  const auth = `Bearer ${token}`
  const cfg = Buffer.from('{"architecture":"amd64","os":"linux"}')
  const cfgDigest = `sha256:${sha256(cfg)}`
  const part1 = Buffer.from('resumable-chunk-one-'.repeat(2048))
  const part2 = Buffer.from('resumable-chunk-two-'.repeat(2048))
  const full = Buffer.concat([part1, part2])
  const digest = `sha256:${sha256(full)}`

  const start = await fetch(`${baseUrl}/v2/${repo}/blobs/uploads/`, {
    method: 'POST',
    headers: { authorization: auth },
  })
  if (start.status !== 202) {
    throw new Error(`Expected 202 starting resumable upload, got ${start.status}`)
  }
  const location = start.headers.get('location')
  if (!location) throw new Error('Missing Location header on upload start')
  const uploadUrl = new URL(location, baseUrl).toString()

  const patch1 = await fetch(uploadUrl, {
    method: 'PATCH',
    headers: {
      authorization: auth,
      'content-type': 'application/octet-stream',
      'content-range': `0-${part1.length - 1}`,
      'content-length': String(part1.length),
    },
    body: part1,
  })
  if (patch1.status !== 202) {
    throw new Error(`Expected 202 on chunk 1 PATCH, got ${patch1.status}`)
  }

  // Trigger 416 offset mismatch and verify server returns recovery Range header
  const mismatch = await fetch(uploadUrl, {
    method: 'PATCH',
    headers: {
      authorization: auth,
      'content-type': 'application/octet-stream',
      'content-range': `${part1.length + 10}-${full.length + 9}`,
      'content-length': String(part2.length),
    },
    body: part2,
  })
  if (mismatch.status !== 416 || mismatch.headers.get('range') !== `0-${part1.length - 1}`) {
    throw new Error(
      `Expected 416 recovery with range 0-${part1.length - 1}, got ${mismatch.status} range=${mismatch.headers.get('range')}`,
    )
  }

  const status = await fetch(uploadUrl, { method: 'GET', headers: { authorization: auth } })
  if (status.status !== 204 || status.headers.get('range') !== `0-${part1.length - 1}`) {
    throw new Error(`Unexpected upload status: ${status.status} range=${status.headers.get('range')}`)
  }

  // Finalize with chunk 2 directly in PUT body
  const finishUrl = new URL(uploadUrl)
  finishUrl.searchParams.set('digest', digest)
  const finish = await fetch(finishUrl.toString(), {
    method: 'PUT',
    headers: {
      authorization: auth,
      'content-type': 'application/octet-stream',
      'content-range': `${part1.length}-${full.length - 1}`,
      'content-length': String(part2.length),
    },
    body: part2,
  })
  if (finish.status !== 201 || finish.headers.get('docker-content-digest') !== digest) {
    throw new Error(`Expected 201 completing upload, got ${finish.status}`)
  }

  const fetched = await fetch(`${baseUrl}/v2/${repo}/blobs/${digest}`, {
    headers: { authorization: auth },
  })
  if (fetched.status !== 200) {
    throw new Error(`Expected 200 downloading assembled blob, got ${fetched.status}`)
  }
  const downloaded = new Uint8Array(await fetched.arrayBuffer())
  if (sha256(downloaded) !== sha256(full)) {
    throw new Error('Resumable upload blob checksum mismatch')
  }

  // Push a Docker V2 Schema 2 manifest referencing the assembled blob
  const cfgPut = await fetch(`${baseUrl}/v2/${repo}/blobs/uploads/?digest=${cfgDigest}`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/octet-stream' },
    body: cfg,
  })
  if (cfgPut.status !== 201) {
    throw new Error(`Expected 201 uploading Docker config blob, got ${cfgPut.status}`)
  }
  const dockerMediaType = 'application/vnd.docker.distribution.manifest.v2+json'
  const dockerManifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: dockerMediaType,
    config: {
      mediaType: 'application/vnd.docker.container.image.v1+json',
      digest: cfgDigest,
      size: cfg.length,
    },
    layers: [{ mediaType: 'application/vnd.docker.image.rootfs.diff.tar.gzip', digest, size: full.length }],
  })
  const dockerPut = await fetch(`${baseUrl}/v2/${repo}/manifests/docker-v2`, {
    method: 'PUT',
    headers: { authorization: auth, 'content-type': dockerMediaType },
    body: dockerManifest,
  })
  if (dockerPut.status !== 201) {
    throw new Error(`Expected 201 pushing Docker V2 manifest, got ${dockerPut.status}`)
  }
}

async function main(): Promise<void> {
  const { origin: baseUrl, token } = smokeEnv()
  const url = new URL(baseUrl)
  const host = url.host
  const plainHttp = url.protocol === 'http:' ? ['--plain-http'] : []
  const orasBin = nativeTool('oras', 'ORAS_BIN')

  const workDir = mkdtempSync(join(tmpdir(), 'flarehouse-oci-smoke-'))
  try {
    const pushDir = join(workDir, 'push')
    const pullDir = join(workDir, 'pull')
    mkdirSync(pushDir, { recursive: true })
    mkdirSync(pullDir, { recursive: true })

    // Verify unauthenticated /v2/ returns OCI 401 challenge
    const unauth = await fetch(`${baseUrl}/v2/`)
    if (unauth.status !== 401 || unauth.headers.get('docker-distribution-api-version') !== 'registry/2.0') {
      throw new Error(`Expected 401 OCI challenge on /v2/, got ${unauth.status}`)
    }

    // Isolated registry credentials via real `oras login --password-stdin`
    const configPath = join(workDir, 'config.json')
    writeFileSync(configPath, '{}', { mode: 0o600 })

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: workDir,
      DOCKER_CONFIG: workDir,
      XDG_CONFIG_HOME: workDir,
      XDG_CACHE_HOME: workDir,
    }
    const common = [...plainHttp, '--registry-config', configPath]

    runOras(orasBin, ['login', ...common, '-u', 'flarehouse', '--password-stdin', host], {
      cwd: workDir,
      env,
      input: `${token}\n`,
    })

    const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
    const repo = `smoke/oci-${suffix}`
    const copyRepo = `smoke/oci-copy-${suffix}`
    const refV1 = `${host}/${repo}:v1`
    const refV2 = `${host}/${repo}:v2`
    const refIdx = `${host}/${repo}:index`
    const refCopy = `${host}/${copyRepo}:copied`

    const textData = Buffer.from(`flarehouse-oci-smoke:${repo}\n`)
    const binData = Buffer.alloc(128 * 1024)
    for (let i = 0; i < binData.length; i++) {
      binData[i] = (i * 31 + 17) & 0xff
    }
    const sigData = Buffer.from(`sig:${sha256(binData)}\n`)

    writeFileSync(join(pushDir, 'hello.txt'), textData)
    writeFileSync(join(pushDir, 'payload.bin'), binData)
    writeFileSync(join(pushDir, 'sig.txt'), sigData)

    // 1. Real ORAS push
    runOras(
      orasBin,
      ['push', ...common, refV1, 'hello.txt:text/plain', 'payload.bin:application/octet-stream'],
      { cwd: pushDir, env },
    )

    // 2. Real ORAS tag
    runOras(orasBin, ['tag', ...common, refV1, 'v2'], { cwd: pushDir, env })

    // 3. Real ORAS repo tags
    const tagsOut = runOras(orasBin, ['repo', 'tags', ...common, `${host}/${repo}`], {
      cwd: pushDir,
      env,
    })
    const tags = tagsOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (!tags.includes('v1') || !tags.includes('v2')) {
      throw new Error(`Expected tags v1 and v2, got: ${tags.join(', ')}`)
    }

    // 4. Real ORAS manifest fetch
    const manifestJson = runOras(orasBin, ['manifest', 'fetch', ...common, refV2], {
      cwd: pushDir,
      env,
    })
    const manifest = JSON.parse(manifestJson) as { schemaVersion?: number; layers?: unknown[] }
    if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers) || manifest.layers.length !== 2) {
      throw new Error(`Unexpected manifest from oras manifest fetch: ${manifestJson}`)
    }

    const blobPath = join(workDir, 'blob.bin')
    runOras(
      orasBin,
      ['blob', 'fetch', ...common, '--output', blobPath, `${host}/${repo}@sha256:${sha256(binData)}`],
      { cwd: workDir, env },
    )
    if (!readFileSync(blobPath).equals(binData)) throw new Error('ORAS blob fetch returned different bytes')

    // 5. Real ORAS pull & byte-for-byte verification
    runOras(orasBin, ['pull', ...common, '-o', pullDir, refV2], { cwd: workDir, env })
    if (!readFileSync(join(pullDir, 'hello.txt')).equals(textData)) {
      throw new Error('Pulled hello.txt content mismatch')
    }
    if (!readFileSync(join(pullDir, 'payload.bin')).equals(binData)) {
      throw new Error('Pulled payload.bin content mismatch')
    }

    // 6. Real ORAS OCI 1.1 attach + discover
    runOras(
      orasBin,
      [
        'attach',
        ...common,
        '--artifact-type',
        'application/vnd.flarehouse.smoke.sig',
        refV2,
        'sig.txt:text/plain',
      ],
      { cwd: pushDir, env },
    )
    const discoverOut = runOras(orasBin, ['discover', ...common, '--format', 'json', refV2], {
      cwd: pushDir,
      env,
    })
    const discovered = JSON.parse(discoverOut) as {
      manifests?: { artifactType?: string }[]
      referrers?: { artifactType?: string }[]
    }
    const entries = discovered.manifests ?? discovered.referrers ?? []
    if (!entries.some((r) => r.artifactType === 'application/vnd.flarehouse.smoke.sig')) {
      throw new Error(`Expected referrer in oras discover output: ${discoverOut}`)
    }

    // 7. Resumable chunked upload + 416 recovery + Docker V2 Schema 2 manifest
    await verifyResumableAndDockerManifest(baseUrl, token, repo)

    // 8. Real ORAS OCI Image Index combining OCI + Docker V2 manifests via `oras manifest push`
    const dockerManifestJson = runOras(
      orasBin,
      ['manifest', 'fetch', ...common, `${host}/${repo}:docker-v2`],
      { cwd: workDir, env },
    )
    const indexPath = join(workDir, 'index.json')
    writeFileSync(
      indexPath,
      JSON.stringify({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            digest: `sha256:${sha256(Buffer.from(manifestJson))}`,
            size: Buffer.byteLength(manifestJson),
          },
          {
            mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
            digest: `sha256:${sha256(Buffer.from(dockerManifestJson))}`,
            size: Buffer.byteLength(dockerManifestJson),
          },
        ],
      }),
    )
    runOras(
      orasBin,
      [
        'manifest',
        'push',
        ...common,
        '--media-type',
        'application/vnd.oci.image.index.v1+json',
        refIdx,
        indexPath,
      ],
      { cwd: workDir, env },
    )
    const idxJson = runOras(orasBin, ['manifest', 'fetch', ...common, refIdx], { cwd: workDir, env })
    const idx = JSON.parse(idxJson) as { manifests?: unknown[] }
    if (!Array.isArray(idx.manifests) || idx.manifests.length !== 2) {
      throw new Error(`Unexpected OCI Image Index: ${idxJson}`)
    }

    // 9. Real ORAS cross-repo recursive copy (artifact + referrers + cross-repo blob mount)
    const cpFlags = url.protocol === 'http:' ? ['--from-plain-http', '--to-plain-http'] : []
    runOras(
      orasBin,
      [
        'cp',
        '-r',
        ...cpFlags,
        '--from-registry-config',
        configPath,
        '--to-registry-config',
        configPath,
        refV2,
        refCopy,
      ],
      { cwd: workDir, env },
    )
    const copyManifest = runOras(orasBin, ['manifest', 'fetch', ...common, refCopy], { cwd: workDir, env })
    if (sha256(Buffer.from(copyManifest)) !== sha256(Buffer.from(manifestJson))) {
      throw new Error('Copied manifest digest mismatch')
    }

    process.stdout.write(
      `OCI smoke passed for ${repo} (login, push, tag, pull, referrers, resumable+416, docker-v2, index, cp)\n`,
    )
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`OCI smoke failed: ${message}\n`)
  process.exit(1)
})
