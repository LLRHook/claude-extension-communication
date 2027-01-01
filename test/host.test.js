const { describe, it } = require('node:test')
const assert = require('node:assert')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { PassThrough, Writable, Duplex } = require('node:stream')

const { encodeNative, createMessageReader, rpc, rpcResult } = require('../src/protocol')
const { createHostBridge, startHost } = require('../src/host')

function tempSocket() {
  const id = Math.random().toString(36).slice(2, 10)
  if (process.platform === 'win32') return '\\\\.\\pipe\\blade-host-test-' + id
  return path.join(os.tmpdir(), 'blade-host-test-' + id + '.sock')
}

function cleanupSocket(sockPath) {
  if (process.platform !== 'win32') {
    try { fs.unlinkSync(sockPath) } catch {}
  }
}

function waitUntil(predicate, timeoutMs = 5000, label = 'condition') {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${label}`))
      }
      setImmediate(check)
    }
    check()
  })
}

function createSlowWritable({ highWaterMark = 4096, delayMs = 0, onMessage }) {
  let peakBufferedBytes = 0
  let overPushedWhileFull = 0
  let isFull = false

  const decoder = createMessageReader(msg => {
    if (onMessage) onMessage(msg)
  })

  const stream = new Writable({
    highWaterMark,
    write(chunk, _enc, cb) {
      if (this.writableLength > peakBufferedBytes) {
        peakBufferedBytes = this.writableLength
      }
      decoder(chunk)
      if (delayMs > 0) {
        setTimeout(cb, delayMs)
      } else {
        setImmediate(cb)
      }
    }
  })

  const origWrite = stream.write.bind(stream)
  stream.write = function trackedWrite(chunk, ...rest) {
    if (isFull) overPushedWhileFull++
    const ok = origWrite(chunk, ...rest)
    if (this.writableLength > peakBufferedBytes) {
      peakBufferedBytes = this.writableLength
    }
    if (!ok) isFull = true
    return ok
  }

  stream.on('drain', () => {
    isFull = false
  })

  return {
    stream,
    get peakBufferedBytes() { return peakBufferedBytes },
    get overPushedWhileFull() { return overPushedWhileFull }
  }
}

function createDuplexPair(highWaterMark = 16 * 1024) {
  const aToB = new PassThrough({ highWaterMark })
  const bToA = new PassThrough({ highWaterMark })

  function makeEnd(readable, writable) {
    const d = new Duplex({
      readableHighWaterMark: highWaterMark,
      writableHighWaterMark: highWaterMark,
      read() {},
      write(chunk, enc, cb) {
        if (writable.write(chunk, enc)) cb()
        else writable.once('drain', cb)
      },
      final(cb) {
        writable.end(cb)
      }
    })
    readable.on('data', chunk => {
      if (!d.push(chunk)) readable.pause()
    })
    readable.on('end', () => d.push(null))
    d._read = () => readable.resume()
    return d
  }

  return [makeEnd(bToA, aToB), makeEnd(aToB, bToA)]
}

describe('createHostBridge', () => {
  it('relays fragmented and concatenated frames bidirectionally with exact fidelity', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const [hostC1, peerC1] = createDuplexPair()
    const [hostC2, peerC2] = createDuplexPair()

    const bridge = createHostBridge({ input, output, autoShutdownOnInputEnd: false })
    bridge.attachClient(hostC1)
    bridge.attachClient(hostC2)

    const outMsgs = []
    output.on('data', createMessageReader(msg => outMsgs.push(msg)))

    const c1Msgs = []
    const c2Msgs = []
    peerC1.on('data', createMessageReader(msg => c1Msgs.push(msg)))
    peerC2.on('data', createMessageReader(msg => c2Msgs.push(msg)))

    // Client 1 sends a large frame split into 37-byte fragments
    const bigReq = rpc('tabs.executeScript', { code: 'x'.repeat(2000), unicode: '🚀你好' })
    const bigFrame = encodeNative(bigReq)
    for (let i = 0; i < bigFrame.length; i += 37) {
      peerC1.write(Buffer.from(bigFrame.subarray(i, Math.min(i + 37, bigFrame.length))))
    }

    // Input (Chrome stdout->host stdin) broadcasts 5 concatenated frames to both clients
    const responses = Array.from({ length: 5 }, (_, i) => rpcResult(i + 1, { idx: i, ok: true }))
    input.write(Buffer.concat(responses.map(encodeNative)))

    await waitUntil(() => outMsgs.length === 1 && c1Msgs.length === 5 && c2Msgs.length === 5, 3000, 'bidirectional relay')

    assert.deepStrictEqual(outMsgs, [bigReq])
    assert.deepStrictEqual(c1Msgs, responses)
    assert.deepStrictEqual(c2Msgs, responses)

    bridge.shutdown()
  })

  it('enforces per-frame backpressure from slow output on concatenated client bursts', async () => {
    const frameCount = 150
    const payload = 'A'.repeat(1000)
    const expected = Array.from({ length: frameCount }, (_, i) => rpcResult(i + 1, payload))
    const allBytes = Buffer.concat(expected.map(encodeNative))

    const received = []
    const hwm = 4096
    const slowOutput = createSlowWritable({
      highWaterMark: hwm,
      onMessage: msg => received.push(msg)
    })

    const input = new PassThrough()
    const client = new PassThrough({ highWaterMark: 4096 })

    const bridge = createHostBridge({ input, output: slowOutput.stream, autoShutdownOnInputEnd: false })
    bridge.attachClient(client)

    // Push concatenated 32KB chunks (each holding ~32 frames) into client
    let offset = 0
    const chunkSize = 32 * 1024
    await new Promise(resolve => {
      function pump() {
        while (offset < allBytes.length) {
          const next = Buffer.from(allBytes.subarray(offset, Math.min(offset + chunkSize, allBytes.length)))
          offset += next.length
          if (!client.write(next)) {
            client.once('drain', pump)
            return
          }
        }
        // End client immediately while slowOutput is still draining
        client.end()
        resolve()
      }
      pump()
    })

    await waitUntil(() => received.length === frameCount, 5000, 'slow output drain')

    assert.strictEqual(received.length, frameCount)
    assert.deepStrictEqual(received.map(m => m.id), expected.map(m => m.id))
    assert.strictEqual(slowOutput.overPushedWhileFull, 0, 'Must not write frames while output is backpressured')
    const maxSingleFrame = encodeNative(expected[0]).length
    assert.ok(
      slowOutput.peakBufferedBytes <= hwm + maxSingleFrame,
      `Expected peakBufferedBytes <= ${hwm + maxSingleFrame}, got ${slowOutput.peakBufferedBytes}`
    )

    bridge.shutdown()
  })

  it('delivers every frame to a slow client within its queue limit before EOF shutdown', async () => {
    const frameCount = 120
    const payload = 'B'.repeat(1000)
    const expected = Array.from({ length: frameCount }, (_, i) => rpcResult(i + 1, payload))
    const allBytes = Buffer.concat(expected.map(encodeNative))

    const received = []
    const hwm = 4096
    const slowClientWritable = createSlowWritable({
      highWaterMark: hwm,
      onMessage: msg => received.push(msg)
    })

    // Wrap slowClientWritable into a Duplex stream so bridge can attach it as a client
    const slowClient = new Duplex({
      writableHighWaterMark: hwm,
      read() {},
      write(chunk, enc, cb) {
        slowClientWritable.stream._write(chunk, enc, cb)
      }
    })
    let peak = 0
    const origWrite = slowClient.write.bind(slowClient)
    slowClient.write = function (chunk, ...rest) {
      const ok = origWrite(chunk, ...rest)
      if (this.writableLength > peak) peak = this.writableLength
      return ok
    }

    const input = new PassThrough({ highWaterMark: 4096 })
    const output = new PassThrough()
    let shutdownCalled = false
    const bridge = createHostBridge({
      input,
      output,
      autoShutdownOnInputEnd: true,
      maxClientQueueBytes: allBytes.length,
      onShutdown: () => { shutdownCalled = true }
    })
    bridge.attachClient(slowClient)

    // Push concatenated 32KB chunks into input and end input immediately
    let offset = 0
    const chunkSize = 32 * 1024
    await new Promise(resolve => {
      function pump() {
        while (offset < allBytes.length) {
          const next = Buffer.from(allBytes.subarray(offset, Math.min(offset + chunkSize, allBytes.length)))
          offset += next.length
          if (!input.write(next)) {
            input.once('drain', pump)
            return
          }
        }
        input.end()
        resolve()
      }
      pump()
    })

    await waitUntil(() => received.length === frameCount && shutdownCalled, 5000, 'slow client drain + shutdown')

    assert.strictEqual(received.length, frameCount)
    assert.deepStrictEqual(received.map(m => m.id), expected.map(m => m.id))
    assert.ok(peak <= allBytes.length, `Expected peak <= ${allBytes.length}, got ${peak}`)
  })

  it('pauses input for a stalled client over its limit, then disconnects it and loses nothing for the others', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const fastClient = new PassThrough()
    const fastReceived = []
    fastClient.on('data', createMessageReader(msg => fastReceived.push(msg)))

    // Never calls its write callback, like a terminal suspended with Ctrl-Z
    const stalledClient = new Duplex({ read() {}, write() {} })
    const clientErrors = []
    const bridge = createHostBridge({
      input,
      output,
      autoShutdownOnInputEnd: false,
      maxClientQueueBytes: 1000,
      clientStallMs: 300,
      onClientError: (err, client) => clientErrors.push([err.code, client])
    })
    bridge.attachClient(stalledClient)
    bridge.attachClient(fastClient)

    const msgs = Array.from({ length: 200 }, (_, i) => rpcResult(i + 1, 'P'.repeat(100)))
    input.write(Buffer.concat(msgs.slice(0, 3).map(encodeNative)))
    await waitUntil(() => fastReceived.length === 3, 2000, 'frames while the other client is stalled')
    assert.strictEqual(bridge.isInputBackpressured, false)

    const started = Date.now()
    for (const msg of msgs.slice(3)) input.write(encodeNative(msg))
    await waitUntil(() => bridge.isInputBackpressured, 2000, 'input pause')
    assert.strictEqual(bridge.clientCount, 2, 'A full queue alone must not disconnect a client')
    assert.ok(fastReceived.length < 12, 'Frames past the limit must wait outside the queue')

    await waitUntil(() => fastReceived.length === msgs.length, 2000, 'all frames for the healthy client')
    assert.ok(Date.now() - started < 1000, 'The others must not wait much longer than the grace period')
    assert.deepStrictEqual(fastReceived, msgs)
    assert.deepStrictEqual(clientErrors, [['ERR_BRIDGE_CLIENT_STALLED', stalledClient]])
    assert.ok(stalledClient.destroyed)
    assert.strictEqual(bridge.isInputBackpressured, false)
    assert.strictEqual(bridge.clientCount, 1)

    bridge.shutdown()
  })

  it('keeps a slow client that is still reading, even through one frame longer than the grace period', async () => {
    const input = new PassThrough()
    const received = []
    const decode = createMessageReader(msg => received.push(msg))
    const slow = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        decode(chunk)
        setTimeout(cb, 40)
      }
    })
    const errors = []
    const bridge = createHostBridge({
      input, output: new PassThrough(), autoShutdownOnInputEnd: false,
      maxClientQueueBytes: 1000, clientStallMs: 250, onClientError: err => errors.push(err.code)
    })
    bridge.attachClient(slow)
    const msgs = [1, 2].map(id => rpcResult(id, 'S'.repeat(1024 * 1024)))
    const started = Date.now()
    for (const msg of msgs) input.write(encodeNative(msg))
    await waitUntil(() => received.length === 2, 10000, 'both large frames')
    assert.ok(Date.now() - started > 1000, 'The client must be slower than the grace period')
    assert.deepStrictEqual(received, msgs)
    assert.deepStrictEqual(errors, [])
    assert.strictEqual(bridge.clientCount, 1)
    bridge.shutdown()
  })

  it('resumes input when a full client disconnects by itself', async () => {
    const input = new PassThrough()
    const healthy = new PassThrough()
    const ids = []
    healthy.on('data', createMessageReader(msg => ids.push(msg.id)))
    const full = new Duplex({ read() {}, write() {} })
    const bridge = createHostBridge({
      input, output: new PassThrough(), autoShutdownOnInputEnd: false, maxClientQueueBytes: 100
    })
    bridge.attachClient(full)
    bridge.attachClient(healthy)
    for (let id = 1; id <= 10; id++) input.write(encodeNative(rpcResult(id, 'x'.repeat(100))))
    await waitUntil(() => bridge.isInputBackpressured, 2000, 'input pause')
    full.destroy()
    await waitUntil(() => ids.length === 10, 2000, 'remaining frames')
    assert.strictEqual(bridge.isInputBackpressured, false)
    bridge.shutdown()
  })

  it('hands queued frames to the client when the bridge is stopped', async () => {
    const input = new PassThrough()
    const received = []
    const decode = createMessageReader(msg => received.push(msg.id))
    const client = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        decode(chunk)
        setTimeout(cb, 5)
      }
    })
    const bridge = createHostBridge({ input, output: new PassThrough(), autoShutdownOnInputEnd: false })
    bridge.attachClient(client)
    for (let id = 1; id <= 5; id++) input.write(encodeNative(rpcResult(id, 'x'.repeat(100_000))))
    await waitUntil(() => received.length === 1, 2000, 'first frame')
    bridge.shutdown()
    await once(client, 'finish')
    assert.deepStrictEqual(received, [1, 2, 3, 4, 5])
  })

  it('sends one frame above the queue limit to a client that has caught up', async () => {
    const input = new PassThrough()
    const client = new PassThrough()
    const received = []
    client.on('data', createMessageReader(msg => received.push(msg)))
    const bridge = createHostBridge({
      input, output: new PassThrough(), autoShutdownOnInputEnd: false, maxClientQueueBytes: 10
    })
    bridge.attachClient(client)
    const large = rpcResult(1, 'L'.repeat(5000))
    input.write(encodeNative(large))
    await waitUntil(() => received.length === 1, 2000, 'large frame')
    assert.deepStrictEqual(received, [large])
    bridge.shutdown()
  })

  it('rejects an invalid queue limit or grace period', () => {
    for (const clientStallMs of [0, -1, 1.5, 2 ** 31, '10']) {
      assert.throws(() => createHostBridge({
        input: new PassThrough(), output: new PassThrough(), clientStallMs
      }), /clientStallMs/)
    }
    for (const maxClientQueueBytes of [0, -1, 1.5, Infinity, '10']) {
      assert.throws(() => createHostBridge({
        input: new PassThrough(), output: new PassThrough(), maxClientQueueBytes
      }), /maxClientQueueBytes/)
    }
  })

  it('isolates malformed client frames without disrupting other clients', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const badClient = new PassThrough()
    const goodClient = new PassThrough()

    const outMsgs = []
    output.on('data', createMessageReader(msg => outMsgs.push(msg)))

    const clientErrors = []
    const bridge = createHostBridge({
      input,
      output,
      maxMessageBytes: 256,
      autoShutdownOnInputEnd: false,
      onClientError: (err, client) => clientErrors.push({ err, client })
    })
    bridge.attachClient(badClient)
    bridge.attachClient(goodClient)

    // Bad client sends an oversized length header
    const bogus = Buffer.alloc(8)
    bogus.writeUInt32LE(1024 * 1024, 0)
    badClient.write(bogus)

    await waitUntil(() => clientErrors.length === 1 && badClient.destroyed, 2000, 'bad client isolation')
    assert.ok(clientErrors[0].err instanceof RangeError)
    assert.strictEqual(clientErrors[0].client, badClient)
    assert.strictEqual(bridge.clientCount, 1)

    // Good client still communicates normally
    const okMsg = rpc('ping', { stillAlive: true })
    goodClient.write(encodeNative(okMsg))
    await waitUntil(() => outMsgs.length === 1, 2000, 'good client delivery')
    assert.deepStrictEqual(outMsgs[0], okMsg)

    bridge.shutdown()
  })

  it('preserves frame atomicity and fairness across multiple concurrent clients under output backpressure', async () => {
    const perClient = 40
    const received = []
    const slowOutput = createSlowWritable({
      highWaterMark: 1024,
      onMessage: msg => received.push(msg)
    })

    const input = new PassThrough()
    const c1 = new PassThrough()
    const c2 = new PassThrough()

    const bridge = createHostBridge({ input, output: slowOutput.stream, autoShutdownOnInputEnd: false })
    bridge.attachClient(c1)
    bridge.attachClient(c2)

    const c1Frames = Buffer.concat(Array.from({ length: perClient }, (_, i) => encodeNative({ from: 'c1', seq: i, pad: '1'.repeat(300) })))
    const c2Frames = Buffer.concat(Array.from({ length: perClient }, (_, i) => encodeNative({ from: 'c2', seq: i, pad: '2'.repeat(300) })))

    // Feed both clients with fragmented chunks
    c1.write(c1Frames)
    c2.write(c2Frames)
    c1.end()
    c2.end()

    await waitUntil(() => received.length === perClient * 2, 5000, 'multi-client backpressured drain')

    const fromC1 = received.filter(m => m.from === 'c1').map(m => m.seq)
    const fromC2 = received.filter(m => m.from === 'c2').map(m => m.seq)
    const expectedSeq = Array.from({ length: perClient }, (_, i) => i)

    assert.deepStrictEqual(fromC1, expectedSeq)
    assert.deepStrictEqual(fromC2, expectedSeq)
    assert.strictEqual(slowOutput.overPushedWhileFull, 0)

    // Verify fairness: first half of received messages contains frames from BOTH clients
    const firstHalf = received.slice(0, perClient)
    assert.ok(firstHalf.some(m => m.from === 'c1'), 'c1 should make progress in first half')
    assert.ok(firstHalf.some(m => m.from === 'c2'), 'c2 should make progress in first half')

    bridge.shutdown()
  })
})

describe('startHost IPC integration', () => {
  it('bridges real local IPC clients with synthetic stdio streams and shuts down cleanly on stdin end', async () => {
    const sockPath = tempSocket()
    const stdin = new PassThrough()
    const stdout = new PassThrough()

    const host = await new Promise((resolve, reject) => {
      const h = startHost({
        sockPath,
        input: stdin,
        output: stdout,
        registerSignals: false,
        onError: reject,
        onListen: () => resolve(h)
      })
    })

    try {
      // Echo Chrome side: stdout -> transform -> stdin
      stdout.on('data', createMessageReader(msg => {
        const reply = rpcResult(msg.id, { echoed: msg.method, len: msg.params.data.length })
        const frame = encodeNative(reply)
        // Fragment reply across 2 chunks
        stdin.write(frame.subarray(0, 3))
        stdin.write(frame.subarray(3))
      }))

      const conn = await new Promise((resolve, reject) => {
        const c = net.createConnection(sockPath, () => resolve(c))
        c.on('error', reject)
      })

      const replies = []
      conn.on('data', createMessageReader(msg => replies.push(msg)))

      // Send 2 concatenated requests (one large)
      const req1 = rpc('echo.small', { data: 'hello' })
      const req2 = rpc('echo.large', { data: 'L'.repeat(64 * 1024) })
      conn.write(Buffer.concat([encodeNative(req1), encodeNative(req2)]))

      await waitUntil(() => replies.length === 2, 5000, 'IPC roundtrip replies')

      assert.deepStrictEqual(replies[0], rpcResult(req1.id, { echoed: 'echo.small', len: 5 }))
      assert.deepStrictEqual(replies[1], rpcResult(req2.id, { echoed: 'echo.large', len: 64 * 1024 }))

      // Ending stdin triggers clean host shutdown and closes client socket
      const clientEnded = new Promise(resolve => conn.once('end', resolve))
      stdin.end()
      await clientEnded
    } finally {
      host.shutdown()
      cleanupSocket(sockPath)
    }
  })

  it('sends the whole queue to a socket that has stopped sending, then closes it', { timeout: 10000 }, async () => {
    const sockPath = tempSocket()
    const input = new PassThrough()
    const host = startHost({ sockPath, input, output: new PassThrough(), registerSignals: false })
    await new Promise(resolve => host.server.on('listening', resolve))
    // Half-open, so only the host decides when this side ends.
    const client = net.connect({ path: sockPath, allowHalfOpen: true })
    const ids = []
    try {
      await waitUntil(() => host.bridge.clientCount === 1, 2000, 'client')
      for (let id = 1; id <= 5; id++) input.write(encodeNative(rpcResult(id, 'x'.repeat(1024 * 1024))))
      client.end()
      await new Promise(resolve => setTimeout(resolve, 100))
      client.on('data', createMessageReader(msg => ids.push(msg.id)))
      await once(client, 'end')
      assert.deepStrictEqual(ids, [1, 2, 3, 4, 5])
      await waitUntil(() => host.bridge.clientCount === 0, 2000, 'client removal')
    } finally {
      client.destroy()
      host.shutdown()
      cleanupSocket(sockPath)
    }
  })

  it('keeps serving a healthy socket while another one is suspended', { timeout: 10000 }, async () => {
    const sockPath = tempSocket()
    const input = new PassThrough()
    const output = new PassThrough()
    const dropped = []
    const host = startHost({
      sockPath, input, output, registerSignals: false, maxClientQueueBytes: 2_000_000, clientStallMs: 500,
      onClientError: err => dropped.push(err.code)
    })
    await new Promise(resolve => host.server.on('listening', resolve))
    const connect = () => new Promise(resolve => {
      const socket = net.connect(sockPath, () => resolve(socket))
    })
    const suspended = await connect()
    suspended.on('error', () => {})
    suspended.pause()
    const healthy = await connect()
    const ids = []
    healthy.on('data', createMessageReader(msg => ids.push(msg.id)))
    try {
      await waitUntil(() => host.bridge.clientCount === 2, 2000, 'both clients')
      for (let id = 1; id <= 20; id++) {
        input.write(encodeNative(rpcResult(id, 'x'.repeat(500_000))))
        await waitUntil(() => ids.length === id, 5000, 'message ' + id)
      }
      assert.deepStrictEqual(ids, Array.from({ length: 20 }, (_, i) => i + 1))
      assert.deepStrictEqual(dropped, ['ERR_BRIDGE_CLIENT_STALLED'])
      assert.strictEqual(host.bridge.clientCount, 1)
    } finally {
      suspended.destroy()
      healthy.destroy()
      host.shutdown()
      cleanupSocket(sockPath)
    }
  })
})

// Windows uses one fixed pipe per user, which a running bridge may own.
describe('blade.js host and command line', { skip: process.platform === 'win32' }, () => {
  const blade = path.join(__dirname, '..', 'blade.js')
  const MiB = 1024 * 1024

  async function start(t) {
    // The socket path has to stay short, so do not nest this deeper.
    const dir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'blade-'))
    const env = { ...process.env, TMPDIR: dir }
    const children = []
    t.after(() => {
      for (const child of children) child.kill('SIGKILL')
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const run = (...args) => {
      const child = spawn(process.execPath, [blade, ...args], { env })
      children.push(child)
      return child
    }
    const host = run('chrome-extension://test/')
    await waitUntil(() => fs.readdirSync(dir).length > 0, 5000, 'host socket')
    const client = async () => {
      const child = run()
      const state = { child, ids: [], errors: '', exitCode: null }
      let text = ''
      child.stdout.setEncoding('latin1').on('data', chunk => {
        text += chunk
        if (!chunk.includes('\n')) return
        for (const [, id] of text.matchAll(/"id": (\d+),/g)) state.ids.push(Number(id))
        text = text.slice(text.lastIndexOf('\n') + 1)
      })
      child.stderr.on('data', chunk => { state.errors += chunk })
      child.on('exit', code => { state.exitCode = code })
      // It prints a message only once the host has accepted it.
      const probe = setInterval(() => host.stdin.write(encodeNative({ method: 'ready', params: { id: 0, ready: true } })), 50)
      try {
        await waitUntil(() => state.ids.includes(0), 5000, 'client connection')
      } finally {
        clearInterval(probe)
      }
      return state
    }
    return { host, client }
  }

  const burst = count => Array.from({ length: count }, (_, i) =>
    encodeNative({ method: 'data', params: { id: i + 1, text: 'x'.repeat(MiB) } }))
  const expected = Array.from({ length: 100 }, (_, i) => i + 1)
  const delivered = state => state.ids.filter(id => id > 0)

  it('delivers a burst of 100 messages of 1 MiB to a healthy client', { timeout: 30000 }, async t => {
    const { host, client } = await start(t)
    const healthy = await client()
    for (const frame of burst(100)) host.stdin.write(frame)
    await waitUntil(() => healthy.ids.at(-1) === 100 || healthy.exitCode !== null, 20000, 'the burst')
    assert.deepStrictEqual(delivered(healthy), expected)
    assert.strictEqual(healthy.exitCode, null, healthy.errors)
  })

  it('disconnects a suspended client and delivers the whole burst to the other', { timeout: 40000 }, async t => {
    const { host, client } = await start(t)
    const suspended = await client()
    const healthy = await client()
    suspended.child.kill('SIGSTOP')
    for (const frame of burst(100)) host.stdin.write(frame)
    await waitUntil(() => healthy.ids.at(-1) === 100 || healthy.exitCode !== null, 20000, 'the burst')
    assert.deepStrictEqual(delivered(healthy), expected)
    assert.strictEqual(healthy.exitCode, null, healthy.errors)
    suspended.child.kill('SIGCONT')
    await waitUntil(() => suspended.exitCode !== null, 10000, 'the suspended client to exit')
    assert.strictEqual(suspended.exitCode, 1)
    assert.match(suspended.errors, /Disconnected from host\./)
  })
})
