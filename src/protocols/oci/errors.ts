import { HttpError } from '../../contract.ts'

export const OCI_API_VERSION_HEADER = 'docker-distribution-api-version'
export const OCI_API_VERSION_VALUE = 'registry/2.0'

const UTF8_ENCODER = new TextEncoder()
const BASE_OK_BYTES = UTF8_ENCODER.encode('{}')

export type OciErrorCode =
  | 'BLOB_UNKNOWN'
  | 'BLOB_UPLOAD_INVALID'
  | 'BLOB_UPLOAD_UNKNOWN'
  | 'DIGEST_INVALID'
  | 'MANIFEST_BLOB_UNKNOWN'
  | 'MANIFEST_INVALID'
  | 'MANIFEST_UNKNOWN'
  | 'NAME_INVALID'
  | 'NAME_UNKNOWN'
  | 'SIZE_INVALID'
  | 'TAG_INVALID'
  | 'UNAUTHORIZED'
  | 'DENIED'
  | 'UNSUPPORTED'

export class OciError extends HttpError {
  constructor(
    status: number,
    readonly code: OciErrorCode,
    message: string,
    headers?: HeadersInit,
  ) {
    super(status, message, headers)
  }
}

export function ociHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra)
  headers.set(OCI_API_VERSION_HEADER, OCI_API_VERSION_VALUE)
  return headers
}

export function ociBaseOk(headOnly: boolean): Response {
  return new Response(headOnly ? null : BASE_OK_BYTES, {
    status: 200,
    headers: {
      [OCI_API_VERSION_HEADER]: OCI_API_VERSION_VALUE,
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(BASE_OK_BYTES.byteLength),
      'cache-control': 'no-store',
    },
  })
}

export function ociJson(
  body: unknown,
  status = 200,
  extra?: HeadersInit,
  contentType = 'application/json; charset=utf-8',
  headOnly = false,
): Response {
  const bytes = UTF8_ENCODER.encode(JSON.stringify(body))
  const headers = ociHeaders(extra)
  headers.set('content-type', contentType)
  headers.set('content-length', String(bytes.byteLength))
  if (!headers.has('cache-control')) {
    headers.set('cache-control', 'no-store')
  }
  return new Response(headOnly ? null : bytes, { status, headers })
}

export function ociEmpty(status: number, extra?: HeadersInit): Response {
  const headers = ociHeaders(extra)
  if (status !== 204 && status !== 304 && !headers.has('content-length')) {
    headers.set('content-length', '0')
  }
  return new Response(null, { status, headers })
}

export function ociErrorResponse(
  status: number,
  code: OciErrorCode,
  message: string,
  extra?: HeadersInit,
): Response {
  return ociJson({ errors: [{ code, message }] }, status, extra)
}

export function methodNotAllowed(allowed: readonly string[]): Response {
  return ociErrorResponse(405, 'UNSUPPORTED', 'Method not allowed', {
    allow: allowed.join(', '),
  })
}

export function mapOciError(error: unknown, context?: { notFoundCode?: OciErrorCode }): Response {
  if (error instanceof OciError) {
    return ociErrorResponse(error.status, error.code, error.message, error.headers)
  }
  if (error instanceof HttpError) {
    const code = httpStatusToOciCode(error.status, context?.notFoundCode)
    return ociErrorResponse(error.status, code, error.message, error.headers)
  }
  if (error instanceof URIError || error instanceof SyntaxError) {
    return ociErrorResponse(400, 'UNSUPPORTED', 'Invalid request')
  }
  return ociErrorResponse(503, 'UNSUPPORTED', 'Registry unavailable', { 'retry-after': '2' })
}

function httpStatusToOciCode(status: number, notFoundCode?: OciErrorCode): OciErrorCode {
  switch (status) {
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'DENIED'
    case 404:
      return notFoundCode ?? 'NAME_UNKNOWN'
    case 405:
      return 'UNSUPPORTED'
    case 409:
      return 'BLOB_UPLOAD_INVALID'
    case 413:
      return 'SIZE_INVALID'
    case 416:
      return 'BLOB_UPLOAD_INVALID'
    default:
      return 'UNSUPPORTED'
  }
}
