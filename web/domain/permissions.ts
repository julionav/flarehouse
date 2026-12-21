import type { Action, Format, Grant, SessionInfo } from './schemas.ts'

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])

import { grantMatches } from '../../src/permissions'
export { grantMatches, patternMatches } from '../../src/permissions'

export const canSession = (session: SessionInfo, format: Format, name: string, action: Action): boolean => {
  if (session.owner) return true
  return session.grants.some((grant) => grantMatches(grant, format, name, action))
}

export const effectiveActionsForPackage = (
  session: SessionInfo,
  format: Format,
  name: string,
): ReadonlyArray<Action> => {
  if (session.owner) return ['read', 'publish', 'manage']
  const found: Array<Action> = []
  for (const action of ['read', 'publish', 'manage'] as const) {
    if (canSession(session, format, name, action)) {
      found.push(action)
    }
  }
  return found
}

export const validateGrantPattern = (raw: string): string | null => {
  const value = raw.trim()
  if (value.length === 0) return 'Enter a package pattern such as *, @scope/*, or pkg-name'
  if (value === '*') return null
  if (/\s/.test(value)) return 'Pattern cannot contain whitespace'
  if (value.startsWith('/') || value.includes('//')) return 'Pattern cannot start with / or contain //'
  if (value.includes('*') && !value.endsWith('/*')) {
    return 'Wildcards are only supported as * or a trailing /* prefix'
  }
  const withoutWildcard = value.endsWith('/*') ? value.slice(0, -2) : value
  if (withoutWildcard.length === 0) return 'Prefix before /* cannot be empty'
  if (withoutWildcard.includes('*')) return 'Only one trailing /* wildcard is allowed'
  const segments = withoutWildcard.split('/')
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      return 'Pattern contains an invalid path segment'
    }
    if (FORBIDDEN_SEGMENTS.has(seg)) {
      return `Reserved segment "${seg}" is not allowed`
    }
  }
  return null
}

export const isTokenExpired = (expiresAt: string | null, nowMs: number = Date.now()): boolean => {
  if (expiresAt === null) return false
  const parsed = Date.parse(expiresAt)
  return Number.isFinite(parsed) && parsed <= nowMs
}

export const formatGrantSummary = (grant: Grant): string =>
  `${grant.format}:${grant.pattern} (${grant.actions.join(', ')})`
