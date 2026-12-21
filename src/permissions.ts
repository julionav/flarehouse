import type { Action, Format } from './contract'

// The console and public examples use the very same grant semantics as the server.
// Callers must validate canonical package names before consulting the matcher.
export interface Permission {
  readonly format: Format | '*'
  readonly pattern: string
  readonly actions: readonly Action[]
}

export function patternMatches(pattern: string, name: string) {
  if (pattern === '*') return true
  if (!pattern.endsWith('/*')) return pattern === name
  const prefix = pattern.slice(0, -1)
  return name.startsWith(prefix) && name.length > prefix.length
}

export function grantMatches(grant: Permission, format: Format, name: string, action: Action) {
  return (
    (grant.format === '*' || grant.format === format) &&
    grant.actions.includes(action) &&
    patternMatches(grant.pattern, name)
  )
}
