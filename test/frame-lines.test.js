'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { Writable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const codec = require('../src/frames')
const { encodeLines, decodeLines } = require('../src/frames/lines')

function frame(value) {
  const body = Buffer.from(value)
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length)
  return Buffer.concat([header, body])
}

async function collect(fn, chunks, opts) {
  const data = []
  for await (const buf of fn(chunks, opts)) data.push(buf)
  return Buffer.concat(data)
}

test('bridge re-exports only the public framing API plus its own helpers', () => {
  const protocol = require('../src/protocol')
  assert.equal(Object.keys(codec).length, 5)
  for (const key of Object.keys(codec)) assert.equal(protocol[key], codec[key])
  assert.equal(codec.rpc, undefined)
})

test('the wire format preserves lexical JSON at each byte boundary', async () => {
  const rows = [
    '  {"repeated":1,"repeated":2,"escaped":"\\u00A0\\n\\r"} ',
    '18446744073709551617', '-0', '1e+999', 'true', 'null', '"⚡ café 亀"', ' [1,2,3]'
  ]
  const wire = Buffer.concat(rows.map(frame))
  const lines = Buffer.from(rows.join('\r\n'))
  for (let i = 0; i <= lines.length; i++) {
    const split = [lines.subarray(0, i), new Uint8Array(lines.subarray(i))]
    assert.deepEqual(await collect(encodeLines, split), wire)
  }
  for (let i = 0; i <= wire.length; i++) {
    const split = [new Uint8Array(wire.subarray(0, i)), wire.subarray(i)]
    assert.equal((await collect(decodeLines, split)).toString(), rows.join('\n') + '\n')
  }
})

test('pretty frames flatten external newlines only and keep input unchanged', async () => {
  const body = ' {\r\n  "message": "row\\n2",\n "n": 2.00\n} '
  const bytes = frame(body)
  const out = await collect(decodeLines, [bytes])
  assert.equal(out.toString(), body.replace(/[\r\n]/g, ' ') + '\n')
  assert.deepEqual(bytes, frame(body))
})

test('strict file conversion rejects BOM, blank lines, invalid UTF-8 and partial JSON', async () => {
  const invalid = ['', '   ', '\ufeffnull', '{', '"\r"', '1 2', Buffer.from([34, 255, 34])]
  for (const value of invalid) {
    const body = Buffer.from(value)
    await assert.rejects(collect(encodeLines, [Buffer.from('{}\n'), body, Buffer.from('\n')]), /Record 2/)
    await assert.rejects(collect(decodeLines, [frame('1'), frame(body)]), /Record 2/)
  }
  const text = Buffer.from('{"unpublished sample":zzz}')
  await assert.rejects(collect(encodeLines, [text]), err =>
    err instanceof SyntaxError && !err.message.includes('unpublished'))
})

test('empty streams and empty chunks are fine, truncated frames always fail', async () => {
  const empty = Buffer.alloc(0)
  for (const fn of [encodeLines, decodeLines]) {
    assert.deepEqual(await collect(fn, [empty, empty]), empty)
    await assert.rejects(collect(fn, ['literal']), /byte chunks/)
    for (const maxMessageBytes of [0, 1.5, 67108865, Infinity]) {
      await assert.rejects(collect(fn, [], { maxMessageBytes }), RangeError)
    }
  }
  const f = frame('"⚡"')
  for (let i = 1; i < f.length; i++) {
    await assert.rejects(collect(decodeLines, [frame('42'), f.subarray(0, i)]), /Record 2 is incomplete/)
  }
})

test('the exact record limit excludes CRLF and the frame header', async () => {
  const opts = { maxMessageBytes: 5 }
  const expected = frame('"雪"')
  const crlf = [Buffer.from('"雪"'), Buffer.from('\r'), Buffer.from('\n')]
  assert.deepEqual(await collect(encodeLines, crlf, opts), expected)
  assert.equal((await collect(decodeLines, [expected], opts)).toString(), '"雪"\n')
  await assert.rejects(collect(encodeLines, crlf.slice(0, 2), opts), RangeError)
  await assert.rejects(collect(encodeLines, [Buffer.from('"雪"  \n')], opts), RangeError)
  await assert.rejects(collect(decodeLines, [Buffer.from([6, 0, 0, 0])], opts), RangeError)
})

test('fragment joins count pending bytes and reset even when paused', () => {
  const large = frame(JSON.stringify('☕'.repeat(70001)))
  for (const includeHeader of [false, true]) {
    const received = []
    const read = codec.createFrameReader(buf => received.push(buf), { includeHeader })
    for (const byte of large.subarray(0, 4099)) read(Buffer.from([byte]))
    assert.equal(read.bufferedBytes, 4099)
    read.reset()
    assert.equal(read.bufferedBytes, 0)
    for (let pos = 0; pos < large.length; pos += 17) {
      if (pos === 17 * 145) read.pause()
      read(large.subarray(pos, pos + 17))
      assert.equal(read.bufferedBytes, Math.min(pos + 17, large.length))
    }
    assert.equal(received.length, 0)
    read.resume()
    assert.deepEqual(received, [includeHeader ? large : large.subarray(4)])
    assert.equal(read.bufferedBytes, 0)
  }
})

test('single-byte fragments followed by a burst retain every record in order', () => {
  const text = 'z'.repeat(65538)
  const wire = frame(JSON.stringify(text))
  const values = []
  const read = codec.createMessageReader(item => {
    values.push(item)
    if (values.length === 1) read.pause()
  })
  for (let i = 0; i < 257; i++) read(wire.subarray(i, i + 1))
  const later = Buffer.concat([frame('null'), frame('2')])
  read(Buffer.concat([wire.subarray(257), later]))
  assert.deepEqual(values, [text])
  assert.equal(read.bufferedBytes, later.length)
  read.resume()
  assert.deepEqual(values, [text, null, 2])
  assert.equal(read.bufferedBytes, 0)
})

test('alternating tiny and medium fragments can cross a block boundary', () => {
  const wire = frame(JSON.stringify('雪'.repeat(140000)))
  const read = codec.createFrameReader(body => assert.deepEqual(body, wire.subarray(4)))
  let step = 1
  for (let n = 0; n < wire.length;) {
    read(wire.subarray(n, n + step))
    n += step
    if (n >= 77) step = step === 1 ? 257 : 1
  }
  assert.equal(read.bufferedBytes, 0)
})

test('a body can fill a join block exactly before a fragmented header', () => {
  const text = 'a'.repeat(220000)
  const body = frame(JSON.stringify(text))
  const values = []
  const read = codec.createMessageReader(value => values.push(value))
  for (let i = 0; i < body.length; i++) read(body.subarray(i, i + 1))
  read(Buffer.from([1, 0]))
  read(Buffer.from([0, 0, 55]))
  assert.deepEqual(values, [text, 7])
})

test('large records and compact rows round-trip through a slow sink', async () => {
  const big = JSON.stringify('line 🎵'.repeat(18000)) + '\n'
  const small = '3\n'.repeat(70000)
  const input = Buffer.from(small + big + small + big)
  const got = []
  const sink = new Writable({
    highWaterMark: 3,
    write(part, encoding, done) { got.push(part); setImmediate(done) }
  })
  await pipeline([input], encodeLines, decodeLines, sink)
  assert.ok(got.length > 1 && got.length < 30)
  assert.deepEqual(Buffer.concat(got), input)
})

test('a slow consumer stops the source and a sink error ends iteration', async () => {
  let count = 0
  let closed = false
  async function* source() {
    try {
      for (; count < 100; count++) yield Buffer.from('0\n'.repeat(18000))
    } finally { closed = true }
  }
  const stop = new Writable({
    highWaterMark: 1,
    write(chunk, encoding, done) { setImmediate(() => done(new Error('full disk'))) }
  })
  await assert.rejects(pipeline(source(), encodeLines, stop), /full disk/)
  assert.ok(count < 5)
  assert.equal(closed, true)
})

function command(args, input) {
  return spawnSync(process.execPath, [require.resolve('../src/frames/cli.js'), ...args], { input })
}

test('binary-safe stdin and stdout carry only data', () => {
  const lines = Buffer.from('true\nnull\n')
  const encoded = command(['encode'], lines)
  assert.equal(encoded.status, 0, String(encoded.stderr))
  assert.equal(encoded.stderr.length, 0)
  assert.deepEqual(encoded.stdout, Buffer.concat([frame('true'), frame('null')]))
  const decoded = command(['decode'], encoded.stdout)
  assert.equal(decoded.status, 0, String(decoded.stderr))
  assert.deepEqual(decoded.stdout, lines)
})

test('CLI files appear only on success and an existing output survives', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-lines-'))
  const lines = path.join(folder, 'read me.jsonl')
  const wire = path.join(folder, '測試.frames')
  const back = path.join(folder, 'back.jsonl')
  try {
    fs.writeFileSync(lines, 'null\n')
    assert.equal(command(['encode', lines, wire]).status, 0)
    assert.deepEqual(fs.readFileSync(wire), frame('null'))
    assert.equal(command(['decode', wire, back]).status, 0)
    assert.deepEqual(fs.readFileSync(lines), fs.readFileSync(back))
    const again = command(['decode', wire, lines])
    assert.equal(again.status, 1)
    assert.match(String(again.stderr), /exists/)
    assert.equal(fs.readFileSync(lines, 'utf8'), 'null\n')
    fs.unlinkSync(back)
    fs.writeFileSync(wire, Buffer.concat([frame('42'), Buffer.from([5])]))
    assert.equal(command(['decode', wire, back]).status, 1)
    assert.equal(command(['decode', back, back]).status, 1)
    assert.deepEqual(fs.readdirSync(folder).sort(), [path.basename(lines), path.basename(wire)].sort())
  } finally {
    for (const p of [lines, wire, back]) if (fs.existsSync(p)) fs.unlinkSync(p)
    fs.rmdirSync(folder)
  }
})
