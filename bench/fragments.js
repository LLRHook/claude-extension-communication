'use strict'

// Run with node --expose-gc bench/fragments.js [chunk-bytes] [payload-bytes].
// In the memory sample one byte of the frame is deliberately still missing.
const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const { createFrameReader } = require('../src/frames')

function trial(step, size) {
  const bytes = Buffer.alloc(size + 4, 120)
  bytes.writeUInt32LE(size)
  bytes[4] = bytes[bytes.length - 1] = 34
  let count = 0
  const read = createFrameReader(body => {
    assert.ok(body.equals(bytes.subarray(4)))
    count++
  })

  function feed() {
    const end = bytes.length - 1
    for (let i = 0; i < end; i += step) {
      read(bytes.subarray(i, Math.min(end, i + step)))
    }
    assert.equal(read.bufferedBytes, end)
  }

  const last = bytes.subarray(-1)
  const gc = typeof global.gc === 'function'
  if (gc) global.gc()
  const before = process.memoryUsage()
  feed()
  if (gc) global.gc()
  const after = process.memoryUsage()
  read(last)
  assert.equal(read.bufferedBytes, 0)

  const runs = []
  for (let i = 0; i < 8; i++) {
    if (gc) global.gc()
    const start = performance.now()
    feed()
    read(last)
    if (i > 0) runs.push(performance.now() - start)
  }
  assert.equal(count, 9)
  runs.sort((a, b) => a - b)
  return {
    node: process.version, step, size, count,
    retainedBytes: gc ? after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers : null,
    maxRssKiB: process.resourceUsage().maxRSS,
    medianMs: Number(runs[3].toFixed(3))
  }
}

const step = Number(process.argv[2] || 3)
const size = Number(process.argv[3] || 1024 * 1024)
if (![step, size].every(x => Number.isSafeInteger(x) && x > 0 && x <= 64 * 1024 * 1024) ||
    size < 2 || size > step * 1048576) {
  throw new RangeError('Use a positive integer chunk size and a payload of 2 bytes to 64 MiB in up to 1048576 chunks')
}
console.log(JSON.stringify(trial(step, size)))
