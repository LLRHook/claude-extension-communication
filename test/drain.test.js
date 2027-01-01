const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { Duplex, PassThrough, Writable } = require('node:stream')
const { once } = require('node:events')
const { setImmediate: tick } = require('node:timers/promises')
const { encodeNative } = require('../src/protocol')
const { createHostBridge } = require('../src/host')

const frames = (name, count) => Array.from({ length: count }, (_, i) => encodeNative({ name, i }))
const endpoint = (write = (_data, _enc, cb) => cb()) => new Duplex({ read() {}, write })

function fixture(output, options = {}) {
  const input = new PassThrough()
  const errors = []
  let stopped
  const done = new Promise(resolve => { stopped = resolve })
  let shutdowns = 0
  const bridge = createHostBridge({
    input, output, onError: err => errors.push(err),
    onShutdown() { shutdowns++; stopped() },
    ...options
  })
  return { input, bridge, done, errors, get shutdowns() { return shutdowns } }
}

describe('accepted frames at EOF', { timeout: 5000 }, () => {
  for (const highWaterMark of [1, 256, 1 << 20]) {
    it('finishes a concatenated burst before shutdown at watermark ' + highWaterMark, async () => {
      const source = frames('local', 257)
      const written = []
      const output = new Writable({
        highWaterMark,
        write(chunk, _enc, finish) {
          setImmediate(() => { written.push(chunk); finish() })
        }
      })
      const run = fixture(output)
      const client = endpoint()
      run.bridge.attachClient(client)
      client.push(Buffer.concat(source))
      await once(client, 'data')
      run.input.end()
      await run.done
      assert.equal(run.shutdowns, 1)
      assert.deepEqual(written, source)
      assert.equal(run.bridge.clientCount, 0)
      assert.equal(output.listenerCount('drain'), 0)
      assert.equal(output.listenerCount('error'), 0)
      assert.equal(output.listenerCount('close'), 0)
      assert.equal(output.writableEnded, false)
      assert.deepEqual(run.errors, [])
      client.destroy()
      output.destroy()
    })
  }

  it('freezes ingress and finishes complete frames from a disconnected reader', async () => {
    const received = []
    let finish
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _enc, cb) {
        received.push(chunk)
        if (!finish) finish = cb
        else setImmediate(cb)
      }
    })
    const run = fixture(output)
    const active = endpoint()
    const other = endpoint()
    run.bridge.attachClient(active)
    run.bridge.attachClient(other)
    const accepted = frames('sent', 19)
    active.push(Buffer.concat(accepted))
    await once(active, 'data')
    run.input.end()
    await once(run.input, 'end')
    active.destroy()
    await once(active, 'close')
    const late = endpoint()
    run.bridge.attachClient(late)
    assert(late.destroyed)
    assert(other.isPaused())
    other.push(encodeNative({ late: true }))
    assert.equal(run.shutdowns, 0)
    finish()
    await run.done
    assert.deepEqual(received, accepted)
    assert.deepEqual(run.errors, [])
    other.destroy()
    output.destroy()
  })

  it('waits for broadcast writes below the client watermark', async () => {
    const output = new PassThrough()
    const run = fixture(output)
    const callbacks = []
    const client = endpoint((_data, _enc, cb) => { callbacks.push(cb) })
    run.bridge.attachClient(client)
    run.input.end(Buffer.concat(frames('broadcast', 2)))
    await once(run.input, 'end')
    assert.equal(run.shutdowns, 0)
    callbacks[0]()
    assert.equal(run.shutdowns, 0)
    callbacks[1]()
    await run.done
    assert.equal(run.shutdowns, 1)
    assert.deepEqual(run.errors, [])
    client.destroy()
    output.destroy()
  })

  it('reports a failed write once, even after input has ended', async () => {
    let finish
    const output = new Writable({ write(_data, _enc, cb) { finish = cb } })
    const run = fixture(output)
    const client = endpoint()
    run.bridge.attachClient(client)
    client.push(encodeNative({ id: 1 }))
    await once(client, 'data')
    run.input.end()
    await once(run.input, 'end')
    finish(new Error('output stopped'))
    await run.done
    assert.deepEqual(run.errors.map(e => e.message), ['output stopped'])
    assert.equal(run.shutdowns, 1)
    client.destroy()
  })

  it('limits the entire drain and handles a late error on the borrowed output', async () => {
    let finish
    const output = new Writable({ write(_data, _enc, cb) { finish = cb } })
    const run = fixture(output, { drainTimeoutMs: 35 })
    const client = endpoint()
    run.bridge.attachClient(client)
    client.push(encodeNative({ id: 2 }))
    await once(client, 'data')
    run.input.end()
    await run.done
    assert.deepEqual(run.errors.map(e => e.code), ['ERR_BRIDGE_DRAIN_TIMEOUT'])
    assert.equal(output.destroyed, false)
    finish(new Error('after timeout'))
    await tick()
    await tick()
    assert.equal(run.errors.length, 1)
    assert.equal(output.listenerCount('error'), 0)
    assert.equal(run.shutdowns, 1)
    client.destroy()
  })

  it('lets a caller disable automatic shutdown or abort immediately', async () => {
    const output = new PassThrough()
    const run = fixture(output, { autoShutdownOnInputEnd: false })
    const client = endpoint()
    run.bridge.attachClient(client)
    run.input.end()
    await once(run.input, 'end')
    const expected = encodeNative({ still: 'open' })
    const next = once(output, 'data')
    client.push(expected)
    assert.deepEqual((await next)[0], expected)
    assert.equal(run.shutdowns, 0)
    run.bridge.shutdown()
    run.bridge.shutdown()
    assert.equal(run.shutdowns, 1)
    client.destroy()
    output.destroy()
  })

  it('waits for a delayed output and a delayed broadcast at the same EOF', async () => {
    let releaseOutput, releaseClient
    const output = new Writable({
      highWaterMark: 1,
      write(_data, _enc, cb) { releaseOutput = cb }
    })
    const client = endpoint((_data, _enc, cb) => { releaseClient = cb })
    const run = fixture(output)
    run.bridge.attachClient(client)
    client.push(encodeNative({ n: 'forward' }))
    await once(client, 'data')
    run.input.end(encodeNative({ n: 'back' }))
    await once(run.input, 'end')
    releaseOutput()
    await tick()
    assert.equal(run.shutdowns, 0)
    releaseClient()
    await run.done
    assert.deepEqual(run.errors, [])
    client.destroy()
    output.destroy()
  })

  it('recovers the independent output queue if one client closes', async () => {
    let release
    const output = new Writable({ write(_data, _enc, cb) { release = cb } })
    const run = fixture(output)
    const client = endpoint(() => {})
    run.bridge.attachClient(client)
    client.push(encodeNative({ id: 2 }))
    await once(client, 'data')
    run.input.end(encodeNative({ id: 3 }))
    await once(run.input, 'end')
    client.destroy()
    await once(client, 'close')
    assert.equal(run.shutdowns, 0)
    release()
    await run.done
    assert.equal(run.shutdowns, 1)
    output.destroy()
  })

  it('cannot accept late errors from a timed-out client as a second failure', async () => {
    let finish
    const output = new PassThrough()
    const client = endpoint((_data, _enc, cb) => { finish = cb })
    const run = fixture(output, { drainTimeoutMs: 30 })
    run.bridge.attachClient(client)
    run.input.end(encodeNative({ id: 2 }))
    await run.done
    assert.deepEqual(run.errors.map(e => e.code), ['ERR_BRIDGE_DRAIN_TIMEOUT'])
    finish(new Error('late client error'))
    await tick()
    await tick()
    assert.equal(run.shutdowns, 1)
    assert.equal(client.listenerCount('error'), 0)
    client.destroy()
    output.destroy()
  })

  it('rejects invalid time budgets without attaching stream listeners', () => {
    const input = new PassThrough()
    const output = new PassThrough()
    for (const drainTimeoutMs of [-1, 0, 1.5, 2 ** 31, Infinity, '20']) {
      assert.throws(() => createHostBridge({ input, output, drainTimeoutMs }), /drainTimeoutMs/)
    }
    assert.equal(input.listenerCount('data'), 0)
    assert.equal(output.listenerCount('close'), 0)
    input.destroy()
    output.destroy()
  })
})
