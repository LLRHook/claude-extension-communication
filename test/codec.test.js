const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createMessageReader, createFrameReader, decodeNative, encodeNative } = require('../src/protocol')
const { roundTrip, split } = require('../bench/codec')

test('independent wire vectors agree at every split, including inside UTF-8', () => {
  const values = ['é雪🌙', 'a'.repeat(254)]
  // Literal headers for 11 and 256 JSON bytes catch character counting and endianness.
  const frames = [
    Buffer.from('0b00000022c3a9e99baaf09f8c9922', 'hex'),
    Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.from('"' + values[1] + '"')])
  ]
  assert.deepEqual(values.map(encodeNative), frames)
  const wire = Buffer.concat(frames)
  for (let cut = 0; cut <= wire.length; cut++) {
    const first = wire.subarray(0, cut)
    const last = wire.subarray(cut)
    const { messages, remainder } = decodeNative(first)
    const tail = decodeNative(Buffer.concat([remainder, last]))
    assert.deepEqual([...messages, ...tail.messages], values)
    assert.equal(tail.remainder.length, 0)

    const decoded = []
    const raw = []
    const read = createMessageReader(value => decoded.push(value))
    const relay = createFrameReader(frame => raw.push(frame), { includeHeader: true })
    for (const reader of [read, relay]) {
      reader(first)
      assert.equal(reader.bufferedBytes, remainder.length)
      reader(last)
      assert.equal(reader.bufferedBytes, 0)
    }
    assert.deepEqual(decoded, values)
    assert.deepEqual(raw, frames)
  }
})

test('the byte limit accepts an exact fit and rejects a split oversized header before its body', () => {
  const values = []
  const read = createMessageReader(value => values.push(value), { maxMessageBytes: 5 })
  read(Buffer.from([6, 0, 0]))
  assert.equal(read.bufferedBytes, 3)
  assert.throws(() => read(Buffer.from([0])), RangeError)
  assert.equal(read.bufferedBytes, 0)
  read(encodeNative('雪'))
  assert.deepEqual(values, ['雪'])
})

test('repeated backpressure drains the final burst and bounds both queues', async () => {
  const frames = Array.from({ length: 12 }, (_, i) => encodeNative('🌙' + String(i).padStart(2, '0')))
  const frameSize = frames[0].length
  const highWaterMark = 2 * frameSize + 1 // every third frame crosses the threshold
  const wire = Buffer.concat(frames)
  for (const size of [1, 17, wire.length]) {
    const chunks = split(wire, size)
    const { drains, peakReader, peakWriter } = await roundTrip(frames, chunks, highWaterMark)
    assert.equal(drains, 4)
    assert.equal(peakWriter, highWaterMark - 1 + frameSize)
    // The reader holds either an incomplete frame or the rest of the current chunk.
    assert.ok(peakReader < Math.max(frameSize, size))
    if (size === wire.length) assert.equal(peakReader, wire.length - 3 * frameSize)
  }

  // Below the threshold, finish must still flush the last asynchronous write.
  const tail = await roundTrip(frames, [wire], wire.length + 1)
  assert.equal(tail.drains, 0)
  assert.equal(tail.peakWriter, wire.length)
})
