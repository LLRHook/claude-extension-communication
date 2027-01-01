const assert = require('node:assert/strict')
const { once } = require('node:events')
const { performance } = require('node:perf_hooks')
const { Readable, Writable } = require('node:stream')
const { finished } = require('node:stream/promises')
const { createMessageReader, encodeNative } = require('../src/protocol')

function split(wire, size) {
  const chunks = []
  for (let i = 0; i < wire.length; i += size) chunks.push(wire.subarray(i, i + size))
  return chunks
}

async function roundTrip(frames, chunks, highWaterMark) {
  // Object mode keeps the source from coalescing the chosen byte boundaries.
  const source = Readable.from(chunks, { objectMode: true, highWaterMark: 1 })
  let received = 0
  let drains = 0
  let peakWriter = 0
  let peakReader = 0
  const sink = new Writable({
    highWaterMark,
    write(frame, encoding, done) {
      assert.ok(frame.equals(frames[received]), `wire mismatch at frame ${received}`)
      received++
      setImmediate(done) // keep writes pending until the next turn
    }
  })
  const read = createMessageReader(value => {
    assert.equal(sink.writableNeedDrain, false, 'wrote before drain')
    if (!sink.write(encodeNative(value))) read.pause()
    peakWriter = Math.max(peakWriter, sink.writableLength)
  })

  for await (const chunk of source) {
    read(chunk)
    peakReader = Math.max(peakReader, read.bufferedBytes)
    // A single chunk can fill the sink repeatedly, even on the last input.
    while (read.isPaused()) {
      await once(sink, 'drain')
      drains++
      read.resume()
    }
  }
  await finished(sink.end())
  assert.equal(received, frames.length)
  assert.equal(read.bufferedBytes, 0)
  assert.equal(sink.writableLength, 0)
  return { drains, peakReader, peakWriter }
}

async function benchmark() {
  const highWaterMark = 4096
  console.log(`Node ${process.version} | median of 5 after 1 warm-up | HWM ${highWaterMark} B | sizes and peaks in bytes`)
  const rows = []
  for (const [kind, text] of [['ASCII', 'starlight'], ['UTF-8', 'café🌙']]) {
    const frames = Array.from({ length: 1024 }, (_, i) => encodeNative(`${1000 + i}:${text.repeat(16)}`))
    const wire = Buffer.concat(frames)
    for (const size of [wire.length, 4096, 13]) {
      const chunks = split(wire, size)
      const stats = await roundTrip(frames, chunks, highWaterMark)
      assert.ok(stats.drains > 0)
      assert.ok(stats.peakWriter < highWaterMark + frames[0].length)
      assert.ok(stats.peakReader < Math.max(size, frames[0].length))
      const times = []
      for (let i = 0; i < 5; i++) {
        const start = performance.now()
        const result = await roundTrip(frames, chunks, highWaterMark)
        times.push(performance.now() - start)
        assert.deepEqual(result, stats)
      }
      const ms = times.sort((a, b) => a - b)[2]
      rows.push({
        kind, frames: frames.length, bytes: wire.length, chunk: size,
        ms: ms.toFixed(2), MiBps: (wire.length * 1000 / ms / 2 ** 20).toFixed(2), ...stats
      })
    }
  }
  console.table(rows)
}

if (require.main === module) benchmark().catch(err => {
  console.error(err)
  process.exitCode = 1
})

module.exports = { roundTrip, split }
