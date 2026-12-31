const os = require('os')
const path = require('path')

const EMPTY_BUFFER = Buffer.alloc(0)
const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024 // 64 MiB (Chromium native messaging limit)
const SLAB_COMPACT_MAX_TAIL = 4096
const SLAB_COMPACT_MIN_BACKING = 32768

let nextId = 1

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }
  throw new TypeError('Expected a Buffer or Uint8Array chunk')
}

function encodeNative(obj) {
  const json = JSON.stringify(obj)
  if (json === undefined) {
    throw new TypeError('Message is not JSON-serializable')
  }
  const payloadLength = Buffer.byteLength(json, 'utf8')
  if (payloadLength > 0xffffffff) {
    throw new RangeError(`Native message length ${payloadLength} exceeds uint32 maximum`)
  }
  const frame = Buffer.allocUnsafe(4 + payloadLength)
  frame.writeUInt32LE(payloadLength, 0)
  frame.write(json, 4, payloadLength, payloadLength === json.length ? 'latin1' : 'utf8')
  return frame
}

function decodeNative(buffer, options = {}) {
  const buf = toBuffer(buffer)
  const maxMessageBytes = options.maxMessageBytes === undefined
    ? DEFAULT_MAX_MESSAGE_BYTES
    : options.maxMessageBytes
  const messages = []
  const totalLen = buf.length
  let offset = 0

  while (totalLen - offset >= 4) {
    const len = buf.readUInt32LE(offset)
    if (len === 0) {
      throw new SyntaxError('Empty native message payload')
    }
    if (len > maxMessageBytes) {
      throw new RangeError(`Native message length ${len} exceeds maximum ${maxMessageBytes}`)
    }
    const end = offset + 4 + len
    if (end > totalLen) break
    messages.push(JSON.parse(buf.toString('utf8', offset + 4, end)))
    offset = end
  }

  let remainder
  if (offset === 0) {
    remainder = buf
  } else if (offset === totalLen) {
    remainder = EMPTY_BUFFER
  } else {
    remainder = buf.subarray(offset)
  }
  return { messages, remainder }
}

function ipcSocketPath() {
  const user = os.userInfo().username
  if (process.platform === 'win32') return '\\\\.\\pipe\\blade-bridge-' + user
  return path.join(os.tmpdir(), 'blade-bridge-' + user + '.sock')
}

function rpc(method, params = {}) {
  return { jsonrpc: '2.0', id: nextId++, method, params }
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function rpcNotify(method, params = {}) {
  return { jsonrpc: '2.0', method, params }
}

function createReaderCore(onItem, options = {}, parseJson = false) {
  const maxMessageBytes = options.maxMessageBytes === undefined
    ? DEFAULT_MAX_MESSAGE_BYTES
    : options.maxMessageBytes
  const includeHeader = Boolean(options.includeHeader)
  const allowEmpty = Boolean(options.allowEmpty)
  const onError = typeof options.onError === 'function' ? options.onError : null

  const headerBuf = Buffer.allocUnsafe(4)
  let chunks = []
  let headIndex = 0
  let headOffset = 0
  let bufferedBytes = 0
  let expectedLen = -1
  let paused = false
  let draining = false

  function compactQueueIfNeeded() {
    if (headIndex === chunks.length) {
      chunks.length = 0
      headIndex = 0
      headOffset = 0
    } else if (headIndex >= 64 && headIndex * 2 >= chunks.length) {
      chunks = chunks.slice(headIndex)
      headIndex = 0
    }
  }

  function compactTrailingSlab() {
    if (chunks.length - headIndex !== 1 || headOffset === 0) return
    const head = chunks[headIndex]
    const remaining = head.length - headOffset
    if (remaining <= SLAB_COMPACT_MAX_TAIL && head.buffer.byteLength >= SLAB_COMPACT_MIN_BACKING) {
      const copy = Buffer.allocUnsafe(remaining)
      head.copy(copy, 0, headOffset)
      chunks[headIndex] = copy
      headOffset = 0
    }
  }

  function reset() {
    chunks.length = 0
    headIndex = 0
    headOffset = 0
    bufferedBytes = 0
    expectedLen = -1
  }

  function peekHeader() {
    const head = chunks[headIndex]
    if (head.length - headOffset >= 4) {
      return head.readUInt32LE(headOffset)
    }
    let needed = 4
    let destOff = 0
    let ci = headIndex
    let co = headOffset
    while (needed > 0) {
      const c = chunks[ci]
      const avail = c.length - co
      const take = needed < avail ? needed : avail
      c.copy(headerBuf, destOff, co, co + take)
      destOff += take
      needed -= take
      ci++
      co = 0
    }
    return headerBuf.readUInt32LE(0)
  }

  function skipBytes(count) {
    bufferedBytes -= count
    let remaining = count
    while (remaining > 0) {
      const c = chunks[headIndex]
      const avail = c.length - headOffset
      if (remaining < avail) {
        headOffset += remaining
        return
      }
      remaining -= avail
      chunks[headIndex] = undefined
      headIndex++
      headOffset = 0
    }
    compactQueueIfNeeded()
  }

  function copyBytes(target, count) {
    bufferedBytes -= count
    let destOff = 0
    let remaining = count
    while (remaining > 0) {
      const c = chunks[headIndex]
      const avail = c.length - headOffset
      if (remaining < avail) {
        c.copy(target, destOff, headOffset, headOffset + remaining)
        headOffset += remaining
        return
      }
      c.copy(target, destOff, headOffset, c.length)
      destOff += avail
      remaining -= avail
      chunks[headIndex] = undefined
      headIndex++
      headOffset = 0
    }
    compactQueueIfNeeded()
  }

  function handleError(err) {
    if (onError) {
      onError(err)
      return
    }
    throw err
  }

  function drain() {
    if (draining || paused) return
    draining = true
    try {
      while (!paused) {
        if (expectedLen === -1) {
          if (bufferedBytes < 4) break
          const len = peekHeader()
          if (len === 0 && !allowEmpty) {
            skipBytes(4)
            handleError(new SyntaxError('Empty native message payload'))
            continue
          }
          if (len > maxMessageBytes) {
            const err = new RangeError(`Native message length ${len} exceeds maximum ${maxMessageBytes}`)
            reset()
            handleError(err)
            break
          }
          expectedLen = len
        }

        const totalFrameLen = 4 + expectedLen
        if (bufferedBytes < totalFrameLen) break

        const frameLen = expectedLen
        expectedLen = -1

        const head = chunks[headIndex]
        const headAvail = head.length - headOffset

        if (parseJson) {
          let jsonStr
          if (headAvail >= totalFrameLen) {
            const payloadStart = headOffset + 4
            const payloadEnd = headOffset + totalFrameLen
            headOffset = payloadEnd
            bufferedBytes -= totalFrameLen
            if (headOffset === head.length) {
              chunks[headIndex] = undefined
              headIndex++
              headOffset = 0
              compactQueueIfNeeded()
            }
            jsonStr = head.toString('utf8', payloadStart, payloadEnd)
          } else {
            skipBytes(4)
            const payloadHead = chunks[headIndex]
            if (payloadHead.length - headOffset >= frameLen) {
              const payloadStart = headOffset
              const payloadEnd = headOffset + frameLen
              headOffset = payloadEnd
              bufferedBytes -= frameLen
              if (headOffset === payloadHead.length) {
                chunks[headIndex] = undefined
                headIndex++
                headOffset = 0
                compactQueueIfNeeded()
              }
              jsonStr = payloadHead.toString('utf8', payloadStart, payloadEnd)
            } else {
              const payloadBuf = Buffer.allocUnsafe(frameLen)
              copyBytes(payloadBuf, frameLen)
              jsonStr = payloadBuf.toString('utf8')
            }
          }

          let parsed
          try {
            parsed = JSON.parse(jsonStr)
          } catch (err) {
            handleError(err)
            continue
          }
          onItem(parsed)
        } else if (includeHeader) {
          let frame
          if (headAvail >= totalFrameLen) {
            const start = headOffset
            const end = headOffset + totalFrameLen
            headOffset = end
            bufferedBytes -= totalFrameLen
            if (headOffset === head.length) {
              chunks[headIndex] = undefined
              headIndex++
              headOffset = 0
              compactQueueIfNeeded()
            }
            frame = (start === 0 && end === head.length)
              ? head
              : head.subarray(start, end)
          } else {
            frame = Buffer.allocUnsafe(totalFrameLen)
            copyBytes(frame, totalFrameLen)
          }
          onItem(frame)
        } else {
          let payload
          if (headAvail >= totalFrameLen) {
            const payloadStart = headOffset + 4
            const payloadEnd = headOffset + totalFrameLen
            headOffset = payloadEnd
            bufferedBytes -= totalFrameLen
            if (headOffset === head.length) {
              chunks[headIndex] = undefined
              headIndex++
              headOffset = 0
              compactQueueIfNeeded()
            }
            payload = head.subarray(payloadStart, payloadEnd)
          } else {
            skipBytes(4)
            if (frameLen === 0) {
              payload = EMPTY_BUFFER
            } else {
              const payloadHead = chunks[headIndex]
              if (payloadHead.length - headOffset >= frameLen) {
                const payloadStart = headOffset
                const payloadEnd = headOffset + frameLen
                headOffset = payloadEnd
                bufferedBytes -= frameLen
                if (headOffset === payloadHead.length) {
                  chunks[headIndex] = undefined
                  headIndex++
                  headOffset = 0
                  compactQueueIfNeeded()
                }
                payload = (payloadStart === 0 && payloadEnd === payloadHead.length)
                  ? payloadHead
                  : payloadHead.subarray(payloadStart, payloadEnd)
              } else {
                payload = Buffer.allocUnsafe(frameLen)
                copyBytes(payload, frameLen)
              }
            }
          }
          onItem(payload)
        }
      }

      if (!paused) {
        compactTrailingSlab()
      }
    } finally {
      draining = false
    }
  }

  function reader(chunk) {
    const buf = toBuffer(chunk)
    if (buf.length === 0) return
    chunks.push(buf)
    bufferedBytes += buf.length
    if (!paused) drain()
  }

  reader.pause = function pause() {
    paused = true
  }

  reader.resume = function resume() {
    if (!paused) return
    paused = false
    drain()
  }

  reader.isPaused = function isPaused() {
    return paused
  }

  reader.reset = reset

  Object.defineProperty(reader, 'bufferedBytes', {
    get() {
      return bufferedBytes
    }
  })

  return reader
}

function createFrameReader(onFrame, options = {}) {
  return createReaderCore(onFrame, options, false)
}

function createMessageReader(onMessage, options = {}) {
  return createReaderCore(onMessage, options, true)
}

module.exports = {
  DEFAULT_MAX_MESSAGE_BYTES,
  encodeNative,
  decodeNative,
  createFrameReader,
  createMessageReader,
  ipcSocketPath,
  rpc,
  rpcResult,
  rpcError,
  rpcNotify
}
