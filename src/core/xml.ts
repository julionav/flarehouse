import { HttpError } from '../contract'

export interface XmlElement {
  name: string
  localName: string
  attributes: Record<string, string>
  children: XmlElement[]
  text: string
}

const MAX_XML_BYTES = 512 * 1024
const MAX_DEPTH = 32
const MAX_ELEMENTS = 10_000
const MAX_ATTRIBUTES = 64

const utf8Fatal = new TextDecoder('utf-8', { fatal: true })

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

const NAME_CHAR = new Uint8Array(128)
for (let c = 48; c <= 57; c++) NAME_CHAR[c] = 1
for (let c = 65; c <= 90; c++) NAME_CHAR[c] = 1
for (let c = 97; c <= 122; c++) NAME_CHAR[c] = 1
NAME_CHAR[45] = 1
NAME_CHAR[46] = 1
NAME_CHAR[58] = 1
NAME_CHAR[95] = 1

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 13 || code === 10
}

function isNameCode(code: number): boolean {
  return code < 128 && NAME_CHAR[code] === 1
}

const MAX_ENTITY_LEN = 16

function isValidXmlCodePoint(code: number): boolean {
  if (!Number.isInteger(code)) return false
  if (code === 0x9 || code === 0xa || code === 0xd) return true
  if (code >= 0x20 && code <= 0xd7ff) return true
  if (code >= 0xe000 && code <= 0xfffd) return true
  if (code >= 0x10000 && code <= 0x10ffff) return true
  return false
}

function unescapeEntities(input: string): string {
  const firstAmp = input.indexOf('&')
  if (firstAmp === -1) return input
  let out = input.slice(0, firstAmp)
  let pos = firstAmp
  while (pos < input.length) {
    const semi = input.indexOf(';', pos + 1)
    if (semi === -1 || semi - pos > MAX_ENTITY_LEN) {
      throw new HttpError(400, 'Malformed XML entity reference')
    }
    const entity = input.slice(pos + 1, semi)
    if (entity.length === 0 || /[\s&<]/.test(entity)) {
      throw new HttpError(400, 'Malformed XML entity reference')
    }
    if (Object.hasOwn(NAMED_ENTITIES, entity)) {
      out += NAMED_ENTITIES[entity]
    } else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2)
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        throw new HttpError(400, 'Invalid XML character reference')
      }
      const code = Number.parseInt(hex, 16)
      if (!isValidXmlCodePoint(code)) {
        throw new HttpError(400, 'Invalid XML character reference')
      }
      out += String.fromCodePoint(code)
    } else if (entity.startsWith('#')) {
      const dec = entity.slice(1)
      if (!/^[0-9]{1,7}$/.test(dec)) {
        throw new HttpError(400, 'Invalid XML character reference')
      }
      const code = Number.parseInt(dec, 10)
      if (!isValidXmlCodePoint(code)) {
        throw new HttpError(400, 'Invalid XML character reference')
      }
      out += String.fromCodePoint(code)
    } else {
      throw new HttpError(400, 'Unsupported XML entity reference')
    }
    const nextAmp = input.indexOf('&', semi + 1)
    if (nextAmp === -1) {
      out += input.slice(semi + 1)
      break
    }
    out += input.slice(semi + 1, nextAmp)
    pos = nextAmp
  }
  return out
}

function localNameOf(tagName: string): string {
  const colon = tagName.indexOf(':')
  return colon === -1 ? tagName : tagName.slice(colon + 1)
}

export function parseXml(bytes: Uint8Array): XmlElement {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_XML_BYTES) {
    throw new HttpError(400, 'Invalid XML payload size')
  }
  let text: string
  try {
    text = utf8Fatal.decode(bytes)
  } catch {
    throw new HttpError(400, 'Invalid UTF-8 in XML')
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text.includes('\0')) throw new HttpError(400, 'Invalid NUL byte in XML')

  let pos = 0
  const len = text.length
  const stack: XmlElement[] = []
  let root: XmlElement | null = null
  let elementCount = 0

  while (pos < len) {
    if (text.charCodeAt(pos) === 60) {
      const next = text.charCodeAt(pos + 1)
      if (next === 33) {
        if (text.startsWith('<!--', pos)) {
          const end = text.indexOf('-->', pos + 4)
          if (end === -1) throw new HttpError(400, 'Unterminated XML comment')
          pos = end + 3
          continue
        }
        if (text.startsWith('<![CDATA[', pos)) {
          const end = text.indexOf(']]>', pos + 9)
          if (end === -1) throw new HttpError(400, 'Unterminated XML CDATA section')
          if (stack.length === 0) throw new HttpError(400, 'CDATA outside root element')
          stack[stack.length - 1].text += text.slice(pos + 9, end)
          pos = end + 3
          continue
        }
        throw new HttpError(400, 'XML DTD and entity declarations are forbidden')
      }
      if (next === 63) {
        const end = text.indexOf('?>', pos + 2)
        if (end === -1) throw new HttpError(400, 'Unterminated XML processing instruction')
        pos = end + 2
        continue
      }
      if (next === 47) {
        pos += 2
        const nameStart = pos
        while (pos < len && isNameCode(text.charCodeAt(pos))) pos++
        if (pos === nameStart) throw new HttpError(400, 'Malformed XML name')
        const closeName = text.slice(nameStart, pos)
        while (pos < len && isSpaceCode(text.charCodeAt(pos))) pos++
        if (pos >= len || text.charCodeAt(pos) !== 62) {
          throw new HttpError(400, 'Malformed XML closing tag')
        }
        pos++
        const open = stack.pop()
        if (!open || open.name !== closeName) {
          throw new HttpError(400, 'Mismatched XML closing tag')
        }
        continue
      }

      pos++
      const nameStart = pos
      while (pos < len && isNameCode(text.charCodeAt(pos))) pos++
      if (pos === nameStart) throw new HttpError(400, 'Malformed XML name')
      const name = text.slice(nameStart, pos)
      const attributes: Record<string, string> = Object.create(null)
      let attrCount = 0
      let selfClosing = false

      while (pos < len) {
        while (pos < len && isSpaceCode(text.charCodeAt(pos))) pos++
        if (pos >= len) throw new HttpError(400, 'Unterminated XML start tag')
        const ch = text.charCodeAt(pos)
        if (ch === 62) {
          pos++
          break
        }
        if (ch === 47 && text.charCodeAt(pos + 1) === 62) {
          selfClosing = true
          pos += 2
          break
        }
        const attrStart = pos
        while (pos < len && isNameCode(text.charCodeAt(pos))) pos++
        if (pos === attrStart) throw new HttpError(400, 'Malformed XML attribute name')
        const attrName = text.slice(attrStart, pos)
        while (pos < len && isSpaceCode(text.charCodeAt(pos))) pos++
        if (pos >= len || text.charCodeAt(pos) !== 61) {
          throw new HttpError(400, 'Malformed XML attribute')
        }
        pos++
        while (pos < len && isSpaceCode(text.charCodeAt(pos))) pos++
        const quoteCode = text.charCodeAt(pos)
        if (pos >= len || (quoteCode !== 34 && quoteCode !== 39)) {
          throw new HttpError(400, 'Unquoted XML attribute value')
        }
        const quote = quoteCode === 34 ? '"' : "'"
        pos++
        const valEnd = text.indexOf(quote, pos)
        if (valEnd === -1) throw new HttpError(400, 'Unterminated XML attribute value')
        const rawVal = text.slice(pos, valEnd)
        pos = valEnd + 1
        if (rawVal.includes('<')) throw new HttpError(400, 'Invalid character in XML attribute')
        attrCount++
        if (attrCount > MAX_ATTRIBUTES) throw new HttpError(400, 'Too many XML attributes')
        if (Object.hasOwn(attributes, attrName)) {
          throw new HttpError(400, 'Duplicate XML attribute')
        }
        if (!Object.hasOwn(Object.prototype, attrName) && attrName !== 'prototype') {
          attributes[attrName] = unescapeEntities(rawVal)
        }
      }

      elementCount++
      if (elementCount > MAX_ELEMENTS) throw new HttpError(400, 'XML document has too many elements')

      const element: XmlElement = {
        name,
        localName: localNameOf(name),
        attributes,
        children: [],
        text: '',
      }

      if (stack.length === 0) {
        if (root !== null) throw new HttpError(400, 'Multiple XML root elements')
        root = element
      } else {
        stack[stack.length - 1].children.push(element)
      }

      if (stack.length + 1 > MAX_DEPTH) throw new HttpError(400, 'XML nesting depth exceeded')
      if (!selfClosing) {
        stack.push(element)
      }
      continue
    }

    const nextTag = text.indexOf('<', pos)
    const end = nextTag === -1 ? len : nextTag
    const chunk = text.slice(pos, end)
    pos = end
    if (stack.length === 0) {
      if (chunk.trim().length > 0) throw new HttpError(400, 'Unexpected text outside XML root')
    } else if (chunk.trim().length > 0 || stack[stack.length - 1].text.length > 0) {
      stack[stack.length - 1].text += unescapeEntities(chunk)
    }
  }

  if (stack.length !== 0 || root === null) {
    throw new HttpError(400, 'Incomplete XML document')
  }
  return root
}

export function findChild(element: XmlElement, localName: string): XmlElement | undefined {
  return element.children.find((child) => child.localName === localName)
}

export function findChildren(element: XmlElement, localName: string): XmlElement[] {
  return element.children.filter((child) => child.localName === localName)
}

export function childText(element: XmlElement, localName: string): string | undefined {
  const child = findChild(element, localName)
  if (!child) return undefined
  const value = child.text.trim()
  return value.length > 0 ? value : undefined
}
