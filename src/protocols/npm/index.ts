import { Result, Schema } from 'effect'
import type { Adapter, Registry } from '../../contract.ts'
import { HttpError } from '../../contract.ts'
import { jsonError, jsonResponse, MAX_DIST_TAG_BODY_BYTES, readBoundedJson } from './http.ts'
import { respondDistTags, respondPackument, respondSearch, respondSingleVersion } from './packument.ts'
import { parseNpmRoute, validateDistTag, validateSemver } from './path.ts'
import { handlePublish } from './publish.ts'

const DistTagVersionSchema = Schema.NonEmptyString
const DistTagMapSchema = Schema.Record(Schema.String, Schema.NonEmptyString)

const decodeDistTagVersion = Schema.decodeUnknownResult(DistTagVersionSchema)
const decodeDistTagMap = Schema.decodeUnknownResult(DistTagMapSchema)

function methodNotAllowed(allowed: readonly string[]): Response {
  return jsonError(405, 'Method not allowed', { allow: allowed.join(', ') })
}

async function handleDistTagsList(request: Request, registry: Registry, name: string): Promise<Response> {
  const pkg = await registry.get(name)
  if (!pkg) {
    throw new HttpError(404, 'Not found')
  }
  return respondDistTags(request, pkg)
}

async function handleDistTagSet(
  request: Request,
  registry: Registry,
  name: string,
  tag: string,
): Promise<Response> {
  registry.require('manage', name)
  const raw = await readBoundedJson(request, MAX_DIST_TAG_BODY_BYTES)
  const decoded = decodeDistTagVersion(raw)
  if (Result.isFailure(decoded)) {
    throw new HttpError(400, 'Dist-tag body must be a JSON version string')
  }
  const version = validateSemver(decoded.success)
  await registry.tag(name, tag, version)
  return jsonResponse({ ok: true }, 200)
}

async function handleDistTagDelete(registry: Registry, name: string, tag: string): Promise<Response> {
  registry.require('manage', name)
  await registry.tag(name, tag, null)
  return jsonResponse({ ok: true }, 200)
}

async function handleDistTagsMerge(request: Request, registry: Registry, name: string): Promise<Response> {
  registry.require('manage', name)
  const raw = await readBoundedJson(request, MAX_DIST_TAG_BODY_BYTES)
  const decoded = decodeDistTagMap(raw)
  if (Result.isFailure(decoded)) {
    throw new HttpError(400, 'Dist-tags payload must be an object mapping tag names to versions')
  }
  const entries = Object.entries(decoded.success).map(
    ([rawTag, rawVersion]) => [validateDistTag(rawTag), validateSemver(rawVersion)] as const,
  )
  await registry.setTags(name, Object.fromEntries(entries))
  return jsonResponse({ ok: true }, 200)
}

async function dispatch(request: Request, registry: Registry): Promise<Response> {
  const method = request.method.toUpperCase()
  const isRead = method === 'GET' || method === 'HEAD'
  const route = parseNpmRoute(registry.path)

  switch (route.kind) {
    case 'root': {
      if (!isRead) return methodNotAllowed(['GET', 'HEAD'])
      return jsonResponse({ ok: true, registry: 'flarehouse' }, 200)
    }

    case 'ping': {
      if (!isRead) return methodNotAllowed(['GET', 'HEAD'])
      return jsonResponse({}, 200)
    }

    case 'whoami': {
      if (!isRead) return methodNotAllowed(['GET', 'HEAD'])
      return jsonResponse({ username: registry.actor }, 200)
    }

    case 'search': {
      if (!isRead) return methodNotAllowed(['GET', 'HEAD'])
      const packages = await registry.list()
      return respondSearch(request, packages, registry.base)
    }

    case 'dist-tags': {
      if (isRead) return handleDistTagsList(request, registry, route.name)
      if (method === 'POST') return handleDistTagsMerge(request, registry, route.name)
      return methodNotAllowed(['GET', 'HEAD', 'POST'])
    }

    case 'dist-tag': {
      if (method === 'PUT') return handleDistTagSet(request, registry, route.name, route.tag)
      if (method === 'DELETE') return handleDistTagDelete(registry, route.name, route.tag)
      return methodNotAllowed(['PUT', 'DELETE'])
    }

    case 'tarball': {
      if (!isRead) return methodNotAllowed(['GET', 'HEAD'])
      return registry.download(route.name, route.version, route.filename)
    }

    case 'package': {
      if (isRead) {
        const pkg = await registry.get(route.name)
        if (!pkg) {
          throw new HttpError(404, 'Not found')
        }
        return respondPackument(request, pkg, registry.base)
      }
      if (method === 'PUT') {
        return handlePublish(request, registry, route.name)
      }
      return methodNotAllowed(['GET', 'HEAD', 'PUT'])
    }

    case 'version': {
      if (!isRead) return methodNotAllowed(['GET', 'HEAD'])
      const pkg = await registry.get(route.name)
      if (!pkg) {
        throw new HttpError(404, 'Not found')
      }
      return respondSingleVersion(request, pkg, route.spec, registry.base)
    }

    case 'immutable-rev': {
      return jsonError(405, 'Published versions are immutable in Flarehouse')
    }
  }
}

export const handle: Adapter = async (request, registry) => {
  try {
    return await dispatch(request, registry)
  } catch (err) {
    if (err instanceof HttpError) {
      return jsonError(err.status, err.message, err.headers)
    }
    throw err
  }
}
