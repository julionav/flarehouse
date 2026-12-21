import { HttpError, type Adapter } from '../../contract'

export const handle: Adapter = async (request, registry) => {
  const parts = registry.path.slice(1).split('/').map(decodeURIComponent)
  if (request.method === 'GET' && parts.length === 1 && parts[0] === '')
    return Response.json({ packages: await registry.list() })
  const [name, version, filename] = parts
  if (request.method === 'GET' && parts.length === 1) {
    const pkg = await registry.get(name)
    if (!pkg) throw new HttpError(404, 'Unknown package')
    return Response.json(pkg)
  }
  if (parts.length !== 3) throw new HttpError(404, 'Expected /generic/<name>/<version>/<filename>')
  if (request.method === 'GET' || request.method === 'HEAD') return registry.download(name, version, filename)
  if (request.method !== 'PUT') throw new HttpError(405, 'Method not supported', { allow: 'GET, HEAD, PUT' })
  registry.require('publish', name)
  const data = await registry.ingest(request)
  const contentType = 'application/octet-stream'
  const release = await registry.publish({
    name,
    version,
    files: [{ name: filename, data, contentType }],
    append: true,
  })
  return Response.json(
    release.files.find((f) => f.name === filename),
    { status: 201 },
  )
}
