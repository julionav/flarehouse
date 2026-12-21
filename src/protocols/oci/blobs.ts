import { HttpError, type Registry } from '../../contract.ts'
import { bodyChunks, sha256Of, type Artifact } from '../../core/files'
import { methodNotAllowed, ociEmpty, OciError, ociHeaders } from './errors.ts'
import { mountPath, parseContentRange, validateDigest, validateRepoName } from './route.ts'

function uploadRangeHeader(length: number): string {
  return length === 0 ? '0-0' : `0-${length - 1}`
}

function uploadLocation(base: string, name: string, id: string): string {
  return `${mountPath(base)}/${name}/blobs/uploads/${id}`
}

function blobLocation(base: string, name: string, digest: string): string {
  return `${mountPath(base)}/${name}/blobs/${digest}`
}

function parseContentLengthHeader(request: Request): number | null {
  const raw = request.headers.get('content-length')
  if (raw === null) return null
  if (!/^\d+$/.test(raw)) {
    throw new OciError(400, 'SIZE_INVALID', 'Invalid Content-Length header')
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) {
    throw new OciError(400, 'SIZE_INVALID', 'Invalid Content-Length header')
  }
  return value
}

function checkContentLengthMatches(declared: number | null, actualLength: number): void {
  if (declared !== null && declared !== actualLength) {
    throw new OciError(400, 'SIZE_INVALID', 'Content-Length does not match body size')
  }
}

async function publishBlob(
  registry: Registry,
  name: string,
  digest: string,
  data: Artifact,
  finish?: (commit: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const actual = `sha256:${await sha256Of(data)}`
  if (actual !== digest) {
    throw new OciError(400, 'DIGEST_INVALID', 'Blob digest does not match content')
  }
  const commit = async () => {
    await registry.publish({
      name,
      version: digest,
      metadata: {
        kind: 'blob',
        digest,
        size: data.byteLength,
      },
      files: [{ name: 'blob', data, contentType: 'application/octet-stream' }],
    })
  }
  if (finish) await finish(commit)
  else await commit()
}

async function tryCrossRepoMount(
  registry: Registry,
  targetName: string,
  rawMount: string,
  rawFrom: string,
): Promise<Response | null> {
  let digest: string
  let sourceName: string
  try {
    digest = validateDigest(rawMount)
    sourceName = validateRepoName(rawFrom)
  } catch {
    return null
  }
  if (sourceName === targetName) return null
  // Strictly require read permission on source repo; never reveal existence otherwise.
  if (!registry.can('read', sourceName)) return null

  let upstream: Response
  try {
    upstream = await registry.download(sourceName, digest, 'blob')
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403)) {
      return null
    }
    throw error
  }
  if (upstream.status !== 200) {
    if (upstream.body) await upstream.body.cancel().catch(() => {})
    return null
  }
  const declaredLen = upstream.headers.get('content-length')
  if (declaredLen !== null && Number(declaredLen) > registry.uploadLimit) {
    if (upstream.body) await upstream.body.cancel().catch(() => {})
    return null
  }
  if (!upstream.body) return null
  const bytes = await registry.ingest(bodyChunks(upstream, registry.uploadLimit))
  if (bytes.byteLength > registry.uploadLimit) return null

  try {
    await publishBlob(registry, targetName, digest, bytes)
  } catch (error) {
    if (error instanceof OciError && error.code === 'DIGEST_INVALID') {
      return null
    }
    throw error
  }
  return ociEmpty(201, {
    location: blobLocation(registry.base, targetName, digest),
    'docker-content-digest': digest,
  })
}

export async function handleBlob(
  request: Request,
  registry: Registry,
  name: string,
  digest: string,
): Promise<Response> {
  if (request.method === 'DELETE') {
    throw new OciError(405, 'UNSUPPORTED', 'Blobs are immutable and cannot be deleted', {
      allow: 'GET, HEAD',
    })
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return methodNotAllowed(['GET', 'HEAD'])
  }

  registry.require('read', name)
  let upstream: Response
  try {
    upstream = await registry.download(name, digest, 'blob')
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new OciError(404, 'BLOB_UNKNOWN', 'Blob unknown to registry')
    }
    throw error
  }

  const headers = ociHeaders(upstream.headers)
  headers.set('docker-content-digest', digest)
  headers.delete('content-disposition')
  if (upstream.status === 200 && !headers.has('content-type')) {
    headers.set('content-type', 'application/octet-stream')
  }

  if (request.method === 'HEAD') {
    if (upstream.body) await upstream.body.cancel().catch(() => {})
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers })
  }
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })
}

export async function handleUploadStart(
  request: Request,
  registry: Registry,
  name: string,
  params: URLSearchParams | null,
): Promise<Response> {
  if (request.method !== 'POST') {
    return methodNotAllowed(['POST'])
  }
  registry.require('publish', name)

  const rawDigest = params?.get('digest') ?? null
  if (rawDigest !== null) {
    const digest = validateDigest(rawDigest)
    const declared = parseContentLengthHeader(request)
    if (declared !== null && declared > registry.uploadLimit) {
      throw new OciError(413, 'SIZE_INVALID', 'Blob exceeds maximum size')
    }
    const bytes = await registry.ingest(request)
    checkContentLengthMatches(declared, bytes.byteLength)
    await publishBlob(registry, name, digest, bytes)
    return ociEmpty(201, {
      location: blobLocation(registry.base, name, digest),
      'docker-content-digest': digest,
    })
  }

  const rawMount = params?.get('mount') ?? null
  const rawFrom = params?.get('from') ?? null
  if (rawMount !== null && rawFrom !== null) {
    const mounted = await tryCrossRepoMount(registry, name, rawMount, rawFrom)
    if (mounted) return mounted
  }

  const id = await registry.uploads.start(name)
  return ociEmpty(202, {
    location: uploadLocation(registry.base, name, id),
    range: '0-0',
    'docker-upload-uuid': id,
  })
}

function rangeMismatchError(base: string, name: string, id: string, currentLen: number): OciError {
  return new OciError(416, 'BLOB_UPLOAD_INVALID', 'Upload offset mismatch', {
    location: uploadLocation(base, name, id),
    range: uploadRangeHeader(currentLen),
    'docker-upload-uuid': id,
  })
}

export async function handleUploadSession(
  request: Request,
  registry: Registry,
  name: string,
  id: string,
  params: URLSearchParams | null,
): Promise<Response> {
  registry.require('publish', name)

  if (request.method === 'GET') {
    const existing = await registry.uploads.read(name, id)
    return ociEmpty(204, {
      location: uploadLocation(registry.base, name, id),
      range: uploadRangeHeader(existing.byteLength),
      'docker-upload-uuid': id,
    })
  }

  if (request.method === 'DELETE') {
    await registry.uploads.remove(name, id)
    return ociEmpty(204)
  }

  if (request.method === 'PATCH') {
    const declared = parseContentLengthHeader(request)
    const rangeHeader = request.headers.get('content-range')
    let offset: number
    let chunk: Artifact
    if (rangeHeader !== null) {
      const range = parseContentRange(rangeHeader)
      if (range.length > registry.uploadLimit || range.end >= registry.uploadLimit) {
        throw new OciError(413, 'SIZE_INVALID', 'Upload chunk exceeds maximum blob size')
      }
      if (declared !== null && declared !== range.length) {
        throw new OciError(400, 'SIZE_INVALID', 'Content-Length does not match Content-Range')
      }
      chunk = await registry.ingest(request, range.length)
      checkContentLengthMatches(declared, chunk.byteLength)
      if (chunk.byteLength !== range.length) {
        throw new OciError(400, 'SIZE_INVALID', 'Chunk size does not match Content-Range')
      }
      offset = range.start
    } else {
      const existing = await registry.uploads.read(name, id)
      offset = existing.byteLength
      const remaining = registry.uploadLimit - offset
      if (remaining < 0 || (declared !== null && declared > remaining)) {
        throw new OciError(413, 'SIZE_INVALID', 'Blob exceeds maximum size')
      }
      chunk = await registry.ingest(request, remaining)
      checkContentLengthMatches(declared, chunk.byteLength)
    }

    let total: number
    if (chunk.byteLength > 0) {
      try {
        total = await registry.uploads.append(name, id, offset, chunk)
      } catch (error) {
        if (error instanceof HttpError && error.status === 416) {
          const current = await registry.uploads.read(name, id)
          throw rangeMismatchError(registry.base, name, id, current.byteLength)
        }
        throw error
      }
    } else {
      total = offset
    }
    return ociEmpty(202, {
      location: uploadLocation(registry.base, name, id),
      range: uploadRangeHeader(total),
      'docker-upload-uuid': id,
    })
  }

  if (request.method === 'PUT') {
    const rawDigest = params?.get('digest') ?? null
    if (rawDigest === null) {
      throw new OciError(400, 'DIGEST_INVALID', 'Missing required digest query parameter')
    }
    const digest = validateDigest(rawDigest)
    const declared = parseContentLengthHeader(request)
    const existing = await registry.uploads.read(name, id)
    const remaining = registry.uploadLimit - existing.byteLength
    if (remaining < 0 || (declared !== null && declared > remaining)) {
      throw new OciError(413, 'SIZE_INVALID', 'Blob exceeds maximum size')
    }

    const rangeHeader = request.headers.get('content-range')
    let expectedTailLen: number | null = null
    if (rangeHeader !== null) {
      const range = parseContentRange(rangeHeader)
      if (range.end >= registry.uploadLimit) {
        throw new OciError(413, 'SIZE_INVALID', 'Upload chunk exceeds maximum blob size')
      }
      if (range.start !== existing.byteLength) {
        throw rangeMismatchError(registry.base, name, id, existing.byteLength)
      }
      if (declared !== null && declared !== range.length) {
        throw new OciError(400, 'SIZE_INVALID', 'Content-Length does not match Content-Range')
      }
      expectedTailLen = range.length
    }

    async function* combine() {
      yield* existing.stream()
      yield* bodyChunks(request, expectedTailLen ?? remaining)
    }
    const finalBytes =
      existing.byteLength === 0
        ? await registry.ingest(request, expectedTailLen ?? remaining)
        : await registry.ingest(combine())
    const tailSize = finalBytes.byteLength - existing.byteLength
    checkContentLengthMatches(declared, tailSize)
    if (expectedTailLen !== null && tailSize !== expectedTailLen)
      throw new OciError(400, 'SIZE_INVALID', 'Final chunk size does not match Content-Range')
    await publishBlob(registry, name, digest, finalBytes, existing.finish)
    return ociEmpty(201, {
      location: blobLocation(registry.base, name, digest),
      'docker-content-digest': digest,
    })
  }

  return methodNotAllowed(['GET', 'PATCH', 'PUT', 'DELETE'])
}
