import { HttpError } from '../../contract'
import { childText, findChild, parseXml } from '../../core/xml'

export interface PomMetadata {
  groupId: string
  artifactId: string
  version: string
  packaging: string
  name?: string
  description?: string
  dependencies: {
    groupId: string
    artifactId: string
    version?: string
    scope?: string
    optional?: boolean
  }[]
}

function resolveProps(value: string, props: Map<string, string>): string {
  if (!value.includes('${')) return value
  return value.replace(/\$\{([A-Za-z0-9._-]+)\}/g, (match, key: string) => props.get(key) ?? match)
}

export function parsePom(
  bytes: Uint8Array,
  expectedGroupId: string,
  expectedArtifactId: string,
  expectedVersion: string,
): PomMetadata {
  const root = parseXml(bytes)
  if (root.localName !== 'project') {
    throw new HttpError(400, 'Invalid POM: missing project root element')
  }

  const parent = findChild(root, 'parent')
  const props = new Map<string, string>()
  const propsEl = findChild(root, 'properties')
  if (propsEl) {
    for (const child of propsEl.children) {
      const val = child.text.trim()
      if (val.length > 0) props.set(child.localName, val)
    }
  }
  const parentGroupId = parent ? childText(parent, 'groupId') : undefined
  const parentVersion = parent ? childText(parent, 'version') : undefined
  if (parentGroupId) props.set('project.parent.groupId', parentGroupId)
  if (parentVersion) props.set('project.parent.version', parentVersion)

  const rawGroupId = childText(root, 'groupId') ?? parentGroupId
  const rawArtifactId = childText(root, 'artifactId')
  const rawVersion = childText(root, 'version') ?? parentVersion

  if (!rawArtifactId) {
    throw new HttpError(400, 'Invalid POM: artifactId is required')
  }

  const groupId = rawGroupId ? resolveProps(rawGroupId, props) : undefined
  const artifactId = resolveProps(rawArtifactId, props)
  const version = rawVersion ? resolveProps(rawVersion, props) : undefined

  if (groupId && !groupId.includes('${') && groupId !== expectedGroupId) {
    throw new HttpError(400, 'POM groupId does not match upload path')
  }
  if (!artifactId.includes('${') && artifactId !== expectedArtifactId) {
    throw new HttpError(400, 'POM artifactId does not match upload path')
  }
  if (version && !version.includes('${') && version !== expectedVersion) {
    throw new HttpError(400, 'POM version does not match upload path')
  }

  props.set('project.groupId', expectedGroupId)
  props.set('project.artifactId', expectedArtifactId)
  props.set('project.version', expectedVersion)

  const depsEl = findChild(root, 'dependencies')
  const dependencies: PomMetadata['dependencies'] = []
  if (depsEl) {
    for (const dep of depsEl.children) {
      if (dep.localName !== 'dependency') continue
      const depGroup = childText(dep, 'groupId')
      const depArtifact = childText(dep, 'artifactId')
      if (!depGroup || !depArtifact) continue
      const depVersion = childText(dep, 'version')
      const scope = childText(dep, 'scope')
      const optional = childText(dep, 'optional')
      dependencies.push({
        groupId: resolveProps(depGroup, props),
        artifactId: resolveProps(depArtifact, props),
        ...(depVersion ? { version: resolveProps(depVersion, props) } : {}),
        ...(scope ? { scope } : {}),
        ...(optional === 'true' ? { optional: true } : {}),
      })
    }
  }

  return {
    groupId: expectedGroupId,
    artifactId: expectedArtifactId,
    version: expectedVersion,
    packaging: childText(root, 'packaging') ?? 'jar',
    ...(childText(root, 'name') ? { name: childText(root, 'name') } : {}),
    ...(childText(root, 'description') ? { description: childText(root, 'description') } : {}),
    dependencies,
  }
}

export function validateUploadedMetadataXml(
  bytes: Uint8Array,
  expectedGroupId: string,
  expectedArtifactId: string,
): void {
  const root = parseXml(bytes)
  if (root.localName !== 'metadata') {
    throw new HttpError(400, 'Invalid maven-metadata.xml: missing metadata root element')
  }
  const groupId = childText(root, 'groupId')
  const artifactId = childText(root, 'artifactId')
  if (groupId && groupId !== expectedGroupId) {
    throw new HttpError(400, 'Metadata groupId does not match upload path')
  }
  if (artifactId && artifactId !== expectedArtifactId) {
    throw new HttpError(400, 'Metadata artifactId does not match upload path')
  }
}
