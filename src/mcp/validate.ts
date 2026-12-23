import { formats } from '../contract.ts'
import type { Format } from '../contract.ts'
import { JSON_RPC_ERRORS, McpRpcError } from './types.ts'

const FORMAT_SET = new Set<string>(formats)
const RESERVED_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])
const SECRET_KEY_RE =
  /^(?:auth|bearer|cookie|set-cookie|authorization|x-nuget-apikey)$|(?:^|[_-]|(?=[A-Z]))(?:token|secret|password|passwd|apikey|api[_-]?key|credential|private[_-]?key|access[_-]?key|client[_-]?secret|session[_-]?id)$/i
const SECRET_VALUE_RE = /\b(?:flr_[a-f0-9]{32}_[A-Za-z0-9_-]{43}|owner_[A-Za-z0-9_-]{32,})\b/g

function redactSecretValues(text: string): string {
  return text.replace(SECRET_VALUE_RE, '[redacted]')
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isFormat(value: unknown): value is Format {
  return typeof value === 'string' && FORMAT_SET.has(value)
}

export function parseFormat(value: unknown, field = 'format'): Format {
  if (!isFormat(value)) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": expected one of ${formats.join(', ')}.`,
    )
  }
  return value
}

export function parseOptionalFormat(value: unknown, field = 'format'): Format | undefined {
  if (value === undefined) return undefined
  return parseFormat(value, field)
}

export function parsePackageName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string') {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid "${field}": expected a string.`)
  }
  if (value.length === 0 || value.length > 256 || value.trim() !== value) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": must be 1-256 characters with no leading or trailing whitespace.`,
    )
  }
  if (hasControlChars(value) || value.includes('\\') || value.includes('?') || value.includes('#')) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": contains forbidden characters.`,
    )
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..' || RESERVED_SEGMENTS.has(segment)) {
      throw new McpRpcError(
        JSON_RPC_ERRORS.INVALID_PARAMS,
        `Invalid "${field}": contains an empty, relative, or reserved path segment.`,
      )
    }
  }
  return value
}

export function parseFilename(value: unknown, field = 'file'): string {
  if (typeof value !== 'string') {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid "${field}": expected a string.`)
  }
  if (value.length === 0 || value.length > 256 || value.trim() !== value) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": must be 1-256 characters with no leading or trailing whitespace.`,
    )
  }
  if (
    hasControlChars(value) ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value === '.' ||
    value === '..' ||
    RESERVED_SEGMENTS.has(value)
  ) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": must be a single safe filename segment.`,
    )
  }
  return value
}

export function parseOptionalFilename(value: unknown, field = 'file'): string | undefined {
  if (value === undefined) return undefined
  return parseFilename(value, field)
}

export function parseVersionOrTag(value: unknown, field = 'version'): string {
  if (typeof value !== 'string') {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid "${field}": expected a string.`)
  }
  if (value.length === 0 || value.length > 128 || value.trim() !== value) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": must be 1-128 characters with no leading or trailing whitespace.`,
    )
  }
  if (
    hasControlChars(value) ||
    /\s/.test(value) ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value === '.' ||
    value === '..' ||
    RESERVED_SEGMENTS.has(value)
  ) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": contains forbidden characters or reserved names.`,
    )
  }
  return value
}

export function parseOptionalVersionOrTag(value: unknown, field = 'version'): string | undefined {
  if (value === undefined) return undefined
  return parseVersionOrTag(value, field)
}

export function parseQuery(value: unknown, field = 'query'): string {
  if (typeof value !== 'string') {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid "${field}": expected a string.`)
  }
  if (hasControlChars(value)) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": control characters are not allowed.`,
    )
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 200) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": must be 1-200 non-whitespace characters.`,
    )
  }
  return trimmed
}

export function parseOptionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid "${field}": expected a string.`)
  }
  if (hasControlChars(value) || value.length > maxLength) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": must be at most ${maxLength} characters with no control characters.`,
    )
  }
  return value
}

export function parseBoundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": expected an integer between ${min} and ${max}.`,
    )
  }
  return value
}

export function parseOptionalBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid "${field}": expected a boolean.`)
  }
  return value
}

export function parseEnum<T extends string>(
  value: unknown,
  field: string,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new McpRpcError(
      JSON_RPC_ERRORS.INVALID_PARAMS,
      `Invalid "${field}": expected one of ${allowed.join(', ')}.`,
    )
  }
  return value as T
}

export function rejectUnknownKeys(args: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new McpRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown argument "${key}".`)
    }
  }
}

export function encodePathSegments(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

export function sanitizeMetadata(
  value: unknown,
  maxDepth = 4,
  maxKeys = 40,
  maxStringLength = 1000,
): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const clean = redactSecretValues(value)
    return clean.length > maxStringLength ? `${clean.slice(0, maxStringLength)}…` : clean
  }
  if (maxDepth <= 0) return '[truncated]'

  if (Array.isArray(value)) {
    const out: unknown[] = []
    const limit = Math.min(value.length, maxKeys)
    for (let i = 0; i < limit; i += 1) {
      out.push(sanitizeMetadata(value[i], maxDepth - 1, maxKeys, maxStringLength))
    }
    return out
  }

  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, entry] of Object.entries(value)) {
      if (RESERVED_SEGMENTS.has(key) || SECRET_KEY_RE.test(key)) continue
      if (count >= maxKeys) break
      out[key] = sanitizeMetadata(entry, maxDepth - 1, maxKeys, maxStringLength)
      count += 1
    }
    return out
  }

  return undefined
}

export function extractMetadataStrings(value: unknown, out: string[], maxItems = 60, maxDepth = 3): void {
  if (out.length >= maxItems || value === null || value === undefined) return
  if (typeof value === 'string') {
    const clean = redactSecretValues(value)
    if (clean.length > 0 && clean !== '[redacted]') out.push(clean.slice(0, 500))
    return
  }
  if (maxDepth <= 0) return
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 30) && out.length < maxItems; i += 1) {
      extractMetadataStrings(value[i], out, maxItems, maxDepth - 1)
    }
    return
  }
  if (isRecord(value)) {
    let seen = 0
    for (const [key, entry] of Object.entries(value)) {
      if (RESERVED_SEGMENTS.has(key) || SECRET_KEY_RE.test(key)) continue
      if (seen >= 30 || out.length >= maxItems) break
      extractMetadataStrings(entry, out, maxItems, maxDepth - 1)
      seen += 1
    }
  }
}
