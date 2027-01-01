'use strict'

// File conversion only. Leave number spellings, duplicate members and escape
// sequences intact. JSON.parse validates a record, never supplies the output.
const { TextDecoder } = require('node:util')
const { createFrameReader, DEFAULT_MAX_MESSAGE_BYTES } = require('./index')

const PAGE = 64 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function checkedLimit({ maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
  if (!Number.isSafeInteger(maxMessageBytes) ||
      maxMessageBytes < 1 || maxMessageBytes > DEFAULT_MAX_MESSAGE_BYTES) {
    throw new RangeError(`maxMessageBytes must be between 1 and ${DEFAULT_MAX_MESSAGE_BYTES}`)
  }
  return maxMessageBytes
}

function validate(bytes, index) {
  try {
    JSON.parse(decoder.decode(bytes))
  } catch {
    // JSON.parse and some decoders include input text in the error message.
    throw new SyntaxError(`Record ${index} is not valid UTF-8 JSON`)
  }
}

function asBytes(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }
  throw new TypeError('Expected byte chunks')
}

// Batch short records by input page instead of yielding a Promise per row.
// Output pages never share storage with a caller's input.
function output(binary) {
  let pages = []
  let page
  let reserve = 256
  let used = 0

  function write(data) {
    const n = data.length + (binary ? 4 : 1)
    if (!page || page.length - used < n) {
      if (page) pages.push(page.subarray(0, used))
      page = Buffer.allocUnsafe(Math.max(n, reserve))
      used = 0
    }
    if (binary) {
      page.writeUInt32LE(data.length, used)
      used += 4
    }
    page.set(data, used)
    if (!binary) {
      // A valid JSON string cannot contain raw CR/LF. Only whitespace
      // between tokens can span lines. Escaped newlines remain unchanged.
      if (data.includes(10) || data.includes(13)) {
        for (let i = used; i < used + data.length; i++) {
          if (page[i] === 10 || page[i] === 13) page[i] = 32
        }
      }
      page[used + data.length] = 10
    }
    used += data.length + (binary ? 0 : 1)
  }

  function flush() {
    if (!page) return []
    if (page) pages.push(page.subarray(0, used))
    const result = pages
    pages = []
    page = null
    used = 0
    return result
  }
  function begin(n) {
    reserve = Math.min(PAGE, Math.max(256, binary ? n * 3 : n))
  }
  return { write, flush, begin }
}

async function* decodeLines(source, options) {
  const maxMessageBytes = checkedLimit(options)
  const out = output(false)
  let index = 0
  const read = createFrameReader(payload => {
    validate(payload, ++index)
    out.write(payload)
  }, {
    maxMessageBytes,
    onError(err) {
      throw new err.constructor(`Record ${index + 1}: ${err.message}`)
    }
  })

  for await (const chunk of source) {
    const buf = asBytes(chunk)
    for (let start = 0; start < buf.length; start += PAGE) {
      out.begin(buf.length - start)
      read(buf.subarray(start, start + PAGE))
      for (const part of out.flush()) yield part
    }
  }
  if (read.bufferedBytes) throw new SyntaxError(`Record ${index + 1} is incomplete`)
}

async function* encodeLines(source, options) {
  const max = checkedLimit(options)
  const out = output(true)
  let index = 0
  let pending = Buffer.alloc(0)
  let used = 0

  function tooLarge() {
    throw new RangeError(`Record ${index + 1} exceeds ${max} bytes`)
  }

  function append(bytes) {
    const size = used + bytes.length
    // Permit exactly one extra byte for a possible CR at a split CRLF.
    if (size > max + 1) tooLarge()
    if (size > pending.length) {
      const capacity = Math.min(max + 1, Math.max(4096, size, pending.length * 2))
      const next = Buffer.allocUnsafe(capacity)
      pending.copy(next, 0, 0, used)
      pending = next
    }
    pending.set(bytes, used)
    used = size
    if (used > max && pending[used - 1] !== 13) tooLarge()
  }

  function emit(bytes, terminated) {
    if (used) {
      append(bytes)
      bytes = pending.subarray(0, used)
      used = 0
    }
    if (terminated && bytes[bytes.length - 1] === 13) bytes = bytes.subarray(0, -1)
    if (bytes.length > max) tooLarge()
    validate(bytes, ++index)
    out.write(bytes)
  }

  for await (const chunk of source) {
    const buf = asBytes(chunk)
    for (let start = 0; start < buf.length; start += PAGE) {
      const page = buf.subarray(start, start + PAGE)
      out.begin(page.length)
      let from = 0
      let end
      while ((end = page.indexOf(10, from)) !== -1) {
        emit(page.subarray(from, end), true)
        from = end + 1
      }
      if (from < page.length) append(page.subarray(from))
      for (const part of out.flush()) yield part
    }
  }
  if (used) {
    emit(Buffer.alloc(0), false)
    for (const part of out.flush()) yield part
  }
}

module.exports = { encodeLines, decodeLines }
