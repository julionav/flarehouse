import { HttpError } from '../contract'

// An upstream proxy may enforce a smaller HTTP budget independently.
export const defaultUploadBytes = 100_000_000
export const defaultUnpackedBytes = 64 * 1024 * 1024
export const blockSize = 8 * 1024 * 1024

function byteBudget(value: string | undefined, fallback: number, name: string) {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(n))
    throw new HttpError(503, name + ' must be a positive integer')
  return n
}
export const uploadBudget = (value?: string) =>
  byteBudget(value, defaultUploadBytes, 'FLAREHOUSE_MAX_UPLOAD_BYTES')
export const unpackedBudget = (value?: string) =>
  byteBudget(value, defaultUnpackedBytes, 'FLAREHOUSE_MAX_UNPACKED_BYTES')
