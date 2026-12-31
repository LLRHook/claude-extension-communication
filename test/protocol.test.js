const { describe, it } = require('node:test')
const assert = require('node:assert')

const {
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
} = require('../src/protocol')

describe('encodeNative / decodeNative', () => {
  it('roundtrips a single message', () => {
    const msg = { hello: 'world', num: 42 }
    const encoded = encodeNative(msg)
    const { messages, remainder } = decodeNative(encoded)
    assert.strictEqual(messages.length, 1)
    assert.deepStrictEqual(messages[0], msg)
    assert.strictEqual(remainder.length, 0)
  })

  it('roundtrips multi-byte UTF-8 payloads with accurate byte length header', () => {
    const msg = { emoji: '🚀🎉', cjk: '你好世界', accent: 'café résumé' }
    const encoded = encodeNative(msg)
    const expectedByteLen = Buffer.byteLength(JSON.stringify(msg), 'utf8')
    assert.strictEqual(encoded.readUInt32LE(0), expectedByteLen)
    assert.strictEqual(encoded.length, 4 + expectedByteLen)

    const { messages, remainder } = decodeNative(encoded)
    assert.strictEqual(messages.length, 1)
    assert.deepStrictEqual(messages[0], msg)
    assert.strictEqual(remainder.length, 0)
  })

  it('rejects non-JSON-serializable values in encodeNative', () => {
    assert.throws(() => encodeNative(undefined), TypeError)
    assert.throws(() => encodeNative(() => {}), TypeError)
  })

  it('returns 0 messages for a partial buffer', () => {
    const msg = { key: 'value' }
    const encoded = encodeNative(msg)
    // Chop off last byte so payload is incomplete
    const partial = encoded.subarray(0, encoded.length - 1)
    const { messages, remainder } = decodeNative(partial)
    assert.strictEqual(messages.length, 0)
    assert.strictEqual(remainder.length, partial.length)
  })

  it('returns 0 messages for a partial 1-3 byte header', () => {
    const encoded = encodeNative({ a: 1 })
    for (const len of [1, 2, 3]) {
      const partial = encoded.subarray(0, len)
      const { messages, remainder } = decodeNative(partial)
      assert.strictEqual(messages.length, 0)
      assert.strictEqual(remainder.length, len)
    }
  })

  it('decodes multiple messages in one buffer', () => {
    const a = { a: 1 }
    const b = { b: 2 }
    const c = { c: 3 }
    const buf = Buffer.concat([encodeNative(a), encodeNative(b), encodeNative(c)])
    const { messages, remainder } = decodeNative(buf)
    assert.strictEqual(messages.length, 3)
    assert.deepStrictEqual(messages[0], a)
    assert.deepStrictEqual(messages[1], b)
    assert.deepStrictEqual(messages[2], c)
    assert.strictEqual(remainder.length, 0)
  })

  it('accepts Uint8Array input in decodeNative', () => {
    const encoded = encodeNative({ ok: true })
    const u8 = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength)
    const { messages, remainder } = decodeNative(u8)
    assert.deepStrictEqual(messages, [{ ok: true }])
    assert.strictEqual(remainder.length, 0)
  })

  it('handles a large message (100KB payload)', () => {
    const big = { data: 'x'.repeat(100 * 1024) }
    const encoded = encodeNative(big)
    const { messages, remainder } = decodeNative(encoded)
    assert.strictEqual(messages.length, 1)
    assert.deepStrictEqual(messages[0], big)
    assert.strictEqual(remainder.length, 0)
  })

  it('handles an empty buffer', () => {
    const { messages, remainder } = decodeNative(Buffer.alloc(0))
    assert.strictEqual(messages.length, 0)
    assert.strictEqual(remainder.length, 0)
  })

  it('rejects zero-length and oversized frames in decodeNative', () => {
    const zeroHeader = Buffer.alloc(4)
    zeroHeader.writeUInt32LE(0, 0)
    assert.throws(() => decodeNative(zeroHeader), SyntaxError)

    const hugeHeader = Buffer.alloc(4)
    hugeHeader.writeUInt32LE(DEFAULT_MAX_MESSAGE_BYTES + 1, 0)
    assert.throws(() => decodeNative(hugeHeader), RangeError)

    const customHeader = Buffer.alloc(4)
    customHeader.writeUInt32LE(200, 0)
    assert.throws(() => decodeNative(customHeader, { maxMessageBytes: 128 }), RangeError)
  })
})

describe('rpc helpers', () => {
  it('rpc() returns valid JSON-RPC 2.0 with incrementing ids', () => {
    const first = rpc('methodA', { foo: 1 })
    const second = rpc('methodB')

    assert.strictEqual(first.jsonrpc, '2.0')
    assert.strictEqual(first.method, 'methodA')
    assert.deepStrictEqual(first.params, { foo: 1 })
    assert.strictEqual(typeof first.id, 'number')

    assert.strictEqual(second.jsonrpc, '2.0')
    assert.strictEqual(second.method, 'methodB')
    assert.deepStrictEqual(second.params, {})
    assert.strictEqual(second.id, first.id + 1)
  })

  it('rpcResult() returns correct structure', () => {
    const r = rpcResult(7, { ok: true })
    assert.strictEqual(r.jsonrpc, '2.0')
    assert.strictEqual(r.id, 7)
    assert.deepStrictEqual(r.result, { ok: true })
  })

  it('rpcError() returns correct structure with error code', () => {
    const e = rpcError(9, -32600, 'Invalid request')
    assert.strictEqual(e.jsonrpc, '2.0')
    assert.strictEqual(e.id, 9)
    assert.strictEqual(e.error.code, -32600)
    assert.strictEqual(e.error.message, 'Invalid request')
  })

  it('rpcNotify() has no id field', () => {
    const n = rpcNotify('ping', { ts: 123 })
    assert.strictEqual(n.jsonrpc, '2.0')
    assert.strictEqual(n.method, 'ping')
    assert.deepStrictEqual(n.params, { ts: 123 })
    assert.strictEqual(n.id, undefined)
    assert.ok(!('id' in n))
  })
})

describe('createMessageReader', () => {
  it('handles partial chunks across multiple calls', () => {
    const collected = []
    const reader = createMessageReader(msg => collected.push(msg))

    const full = encodeNative({ step: 1 })
    const mid = Math.floor(full.length / 2)
    reader(full.subarray(0, mid))
    assert.strictEqual(collected.length, 0)

    reader(full.subarray(mid))
    assert.strictEqual(collected.length, 1)
    assert.deepStrictEqual(collected[0], { step: 1 })
  })

  it('handles multiple messages in one chunk', () => {
    const collected = []
    const reader = createMessageReader(msg => collected.push(msg))

    const buf = Buffer.concat([
      encodeNative({ x: 1 }),
      encodeNative({ x: 2 }),
      encodeNative({ x: 3 })
    ])
    reader(buf)
    assert.strictEqual(collected.length, 3)
    assert.deepStrictEqual(collected[0], { x: 1 })
    assert.deepStrictEqual(collected[1], { x: 2 })
    assert.deepStrictEqual(collected[2], { x: 3 })
  })

  it('decodes byte-by-byte fragmented frames with multi-byte UTF-8 and empty chunks', () => {
    const expected = [
      { id: 1, text: '🚀你好café' },
      { id: 2, text: 'a'.repeat(300) },
      { id: 3, nested: { ok: true } }
    ]
    const streamBuf = Buffer.concat(expected.map(encodeNative))
    const collected = []
    const reader = createMessageReader(msg => collected.push(msg))

    for (let i = 0; i < streamBuf.length; i++) {
      if (i % 7 === 0) reader(Buffer.alloc(0))
      reader(streamBuf.subarray(i, i + 1))
    }

    assert.deepStrictEqual(collected, expected)
    assert.strictEqual(reader.bufferedBytes, 0)
  })

  it('handles headers split across chunk boundaries mixed with concatenated frames', () => {
    const msgs = [
      { seq: 1, pad: 'alpha' },
      { seq: 2, pad: 'beta-gamma' },
      { seq: 3, pad: 'delta' }
    ]
    const f1 = encodeNative(msgs[0])
    const f2 = encodeNative(msgs[1])
    const f3 = encodeNative(msgs[2])

    // Chunk 1: full f1 + first 2 bytes of f2's header
    const c1 = Buffer.concat([f1, f2.subarray(0, 2)])
    // Chunk 2: remaining 2 bytes of f2's header + full f2 payload + full f3
    const c2 = Buffer.concat([f2.subarray(2), f3])

    const collected = []
    const reader = createMessageReader(msg => collected.push(msg))
    reader(c1)
    assert.deepStrictEqual(collected, [msgs[0]])
    assert.strictEqual(reader.bufferedBytes, 2)

    reader(c2)
    assert.deepStrictEqual(collected, msgs)
    assert.strictEqual(reader.bufferedBytes, 0)
  })

  it('decodes mixed small and large frames across arbitrary deterministic chunk sizes', () => {
    const expected = []
    for (let i = 0; i < 120; i++) {
      const size = i % 15 === 0 ? 4096 : (i % 5 === 0 ? 250 : 12)
      expected.push({ i, data: 'k'.repeat(size) })
    }
    const all = Buffer.concat(expected.map(encodeNative))

    // Deterministic LCG chunk sizes 1..513 bytes
    let seed = 1337
    const nextSize = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return (seed % 513) + 1
    }

    const collected = []
    const reader = createMessageReader(msg => collected.push(msg))
    let pos = 0
    while (pos < all.length) {
      const sz = nextSize()
      reader(Buffer.from(all.subarray(pos, Math.min(pos + sz, all.length))))
      pos += sz
    }

    assert.strictEqual(collected.length, expected.length)
    assert.deepStrictEqual(collected, expected)
    assert.strictEqual(reader.bufferedBytes, 0)
  })

  it('avoids quadratic Buffer.concat work on heavily fragmented large frames', () => {
    const payload = { jsonrpc: '2.0', id: 1, result: 'Z'.repeat(256 * 1024) }
    const frame = encodeNative(payload)
    const chunks = []
    for (let i = 0; i < frame.length; i += 256) {
      chunks.push(Buffer.from(frame.subarray(i, Math.min(i + 256, frame.length))))
    }

    const origConcat = Buffer.concat
    let concatCalls = 0
    Buffer.concat = function spyConcat(...args) {
      concatCalls++
      return origConcat.apply(Buffer, args)
    }

    try {
      const collected = []
      const reader = createMessageReader(msg => collected.push(msg))
      for (const c of chunks) reader(c)

      assert.strictEqual(collected.length, 1)
      assert.strictEqual(collected[0].result.length, 256 * 1024)
      assert.strictEqual(concatCalls, 0, `Expected 0 Buffer.concat calls, got ${concatCalls}`)
    } finally {
      Buffer.concat = origConcat
    }
  })

  it('supports pause and resume mid-chunk on concatenated frames', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => ({ seq: i + 1 }))
    const chunk1 = Buffer.concat(msgs.slice(0, 8).map(encodeNative))
    const chunk2 = Buffer.concat(msgs.slice(8).map(encodeNative))

    const delivered = []
    let pauseAt = 3
    const reader = createMessageReader(msg => {
      delivered.push(msg)
      if (delivered.length === pauseAt) {
        reader.pause()
      }
    })

    reader(chunk1)
    assert.strictEqual(delivered.length, 3)
    assert.strictEqual(reader.isPaused(), true)
    assert.ok(reader.bufferedBytes > 0)

    // Pushing additional chunks while paused queues them without delivering
    reader(chunk2)
    assert.strictEqual(delivered.length, 3)

    pauseAt = 7
    reader.resume()
    assert.strictEqual(delivered.length, 7)
    assert.strictEqual(reader.isPaused(), true)

    pauseAt = -1
    reader.resume()
    assert.strictEqual(reader.isPaused(), false)
    assert.deepStrictEqual(delivered, msgs)
    assert.strictEqual(reader.bufferedBytes, 0)
  })

  it('reports framing and JSON errors via onError and recovers cleanly', () => {
    const errors = []
    const delivered = []
    const reader = createMessageReader(
      msg => delivered.push(msg),
      { maxMessageBytes: 64, onError: err => errors.push(err) }
    )

    // Frame 1: valid, Frame 2: zero-length, Frame 3: invalid JSON, Frame 4: valid
    const f1 = encodeNative({ ok: 1 })
    const fZero = Buffer.alloc(4)
    const badJsonBody = Buffer.from('{bad json', 'utf8')
    const fBadJson = Buffer.alloc(4 + badJsonBody.length)
    fBadJson.writeUInt32LE(badJsonBody.length, 0)
    badJsonBody.copy(fBadJson, 4)
    const f4 = encodeNative({ ok: 4 })

    reader(Buffer.concat([f1, fZero, fBadJson, f4]))

    assert.deepStrictEqual(delivered, [{ ok: 1 }, { ok: 4 }])
    assert.strictEqual(errors.length, 2)
    assert.ok(errors[0] instanceof SyntaxError)
    assert.ok(errors[1] instanceof SyntaxError)

    // Oversized frame resets buffer and reports RangeError
    const fTooBig = Buffer.alloc(8)
    fTooBig.writeUInt32LE(128, 0)
    reader(fTooBig)
    assert.strictEqual(errors.length, 3)
    assert.ok(errors[2] instanceof RangeError)
    assert.strictEqual(reader.bufferedBytes, 0)

    // Reader still works on fresh valid frames after reset
    reader(encodeNative({ recovered: true }))
    assert.deepStrictEqual(delivered, [{ ok: 1 }, { ok: 4 }, { recovered: true }])
  })
})

describe('createFrameReader', () => {
  it('preserves exact framed bytes with includeHeader: true across concatenated and fragmented chunks', () => {
    const originals = [
      encodeNative({ a: 1 }),
      encodeNative({ b: 'x'.repeat(2048) }),
      encodeNative({ c: '🎉' })
    ]
    const full = Buffer.concat(originals)

    // Single chunk (concatenated fast path)
    const fromSingle = []
    const r1 = createFrameReader(frame => fromSingle.push(Buffer.from(frame)), { includeHeader: true })
    r1(full)
    assert.strictEqual(fromSingle.length, originals.length)
    for (let i = 0; i < originals.length; i++) {
      assert.deepStrictEqual(fromSingle[i], originals[i])
    }

    // Fragmented into 13-byte chunks (crosses headers and payloads)
    const fromFrag = []
    const r2 = createFrameReader(frame => fromFrag.push(Buffer.from(frame)), { includeHeader: true })
    for (let i = 0; i < full.length; i += 13) {
      r2(Buffer.from(full.subarray(i, Math.min(i + 13, full.length))))
    }
    assert.strictEqual(fromFrag.length, originals.length)
    for (let i = 0; i < originals.length; i++) {
      assert.deepStrictEqual(fromFrag[i], originals[i])
    }
  })

  it('delivers exact payload bytes with includeHeader: false', () => {
    const msg = { hello: 'raw-payload' }
    const frame = encodeNative(msg)
    const payloads = []
    const reader = createFrameReader(p => payloads.push(Buffer.from(p)))

    // Split right after 4-byte header to exercise post-header zero-copy path
    reader(frame.subarray(0, 4))
    reader(frame.subarray(4))

    assert.strictEqual(payloads.length, 1)
    assert.deepStrictEqual(JSON.parse(payloads[0].toString('utf8')), msg)
  })
})

describe('ipcSocketPath', () => {
  it('returns a string containing blade-bridge on all platforms', () => {
    const p = ipcSocketPath()
    assert.strictEqual(typeof p, 'string')
    assert.ok(p.includes('blade-bridge'), `Expected path to contain "blade-bridge", got: ${p}`)
  })
})
