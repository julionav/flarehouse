import type { Artifact, Source } from './core/files'

// Public contracts between the protocol adapters, the registry core and the dashboard.
export const formats = ['npm', 'cargo', 'pypi', 'oci', 'maven', 'nuget', 'go', 'generic'] as const
export type Format = (typeof formats)[number]
export const actions = ['read', 'publish', 'manage'] as const
export type Action = (typeof actions)[number]
export interface Grant {
  format: Format | '*'
  pattern: string // exact canonical name, * or a prefix ending in /*  e.g. @acme/*
  actions: Action[] // independent, manage = move tags / yank, never grants token administration
}
export interface TokenInfo {
  id: string
  name: string
  grants: Grant[]
  createdAt: string
  expiresAt: string | null
}
export interface FileInfo {
  name: string
  size: number
  sha256: string // lowercase hex
  blocks?: { blockSize: number; digests: string[] } // older and small files use a single digest
  contentType: string
}
export interface Release {
  version: string
  createdAt: string // ISO
  publisher: string // token ID or owner
  metadata: Record<string, unknown>
  files: FileInfo[]
  yanked?: boolean
}
export interface PackageInfo {
  format: Format
  name: string
  updatedAt: string
  tags: Record<string, string>
  releases: Release[] // publication order, oldest first
}
export interface Publication {
  name: string
  version: string
  metadata?: Record<string, unknown>
  files: { name: string; data: Artifact; contentType?: string }[]
  // For PyPI, Maven, Go etc. Adds new immutable files to an existing release.
  append?: boolean
  // Only protocols where publishing the same bytes names another tag use this. Requires manage for a change.
  retagExisting?: boolean
  // Applied atomically on first publication, evaluated again on conflict. No tag deletion here.
  tags?: (current: PackageInfo) => Record<string, string>
}
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers?: HeadersInit,
  ) {
    super(message)
  }
}
export interface Registry {
  format: Format
  base: string // trusted absolute protocol URL, no trailing slash, e.g. http://127.0.0.1:8787/npm
  path: string // raw percent-encoded URL pathname after mount, leading /, no query
  actor: string // token ID or owner
  readonly uploadLimit: number
  readonly unpackedLimit: number
  ingest(input: Request | Source, limit?: number): Promise<Artifact>
  disposeUploads(): Promise<void>
  // OCI only, opaque upload sessions scoped to publisher + repository
  uploads: {
    start(name: string): Promise<string>
    read(
      name: string,
      id: string,
    ): Promise<{ byteLength: number; stream(): Source; finish(commit: () => Promise<void>): Promise<void> }>
    append(name: string, id: string, offset: number, data: Artifact): Promise<number>
    remove(name: string, id: string): Promise<void>
  }
  can(action: Action, name: string): boolean
  require(action: Action, name: string): void // throws HttpError
  get(name: string): Promise<PackageInfo | null> // read required
  list(): Promise<PackageInfo[]> // read-filtered
  publish(input: Publication): Promise<Release> // publish required
  setTags(
    name: string,
    changes: Record<string, string | null>,
    expected?: Record<string, string | null>,
  ): Promise<void> // all or none
  tag(name: string, tag: string, version: string | null): Promise<void> // manage required
  yank(name: string, version: string, yanked: boolean): Promise<void> // manage required
  download(name: string, version: string, filename: string): Promise<Response> // read required, etag, range, head
}
export type Adapter = (request: Request, registry: Registry) => Promise<Response>
