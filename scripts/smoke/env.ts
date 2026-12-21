import { isAbsolute } from 'node:path'

// Never auto-run executables found in a checkout's ignored directories.
export function nativeTool(name: string, variable: string) {
  const override = process.env[variable]
  if (override && !isAbsolute(override)) throw new Error(`${variable} must be an absolute path`)
  const binary = Bun.which(override || name)
  if (!binary) throw new Error(`Install ${name} on PATH or set ${variable} to a trusted executable`)
  return binary
}

export function smokeEnv() {
  const url = new URL(process.env.FLAREHOUSE_URL ?? 'about:blank')
  const token = process.env.FLAREHOUSE_TOKEN
  if (
    !token ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !['http:', 'https:'].includes(url.protocol)
  ) {
    throw new Error('Provide a local FLAREHOUSE_URL and temporary FLAREHOUSE_TOKEN')
  }
  return { origin: url.origin, auth: { authorization: 'Bearer ' + token }, token }
}

export function redact(message: string) {
  const secret = process.env.FLAREHOUSE_TOKEN
  if (!secret) return message
  return [secret, btoa('flarehouse:' + secret), btoa('__token__:' + secret)].reduce(
    (out, s) => out.replaceAll(s, '[redacted]'),
    message,
  )
}
