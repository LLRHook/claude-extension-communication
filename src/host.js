const net = require('net')
const fs = require('fs')
const { createFrameReader, ipcSocketPath } = require('./protocol')

function createHostBridge(options = {}) {
  const input = options.input || process.stdin
  const output = options.output || process.stdout
  const maxMessageBytes = options.maxMessageBytes
  const onError = typeof options.onError === 'function' ? options.onError : null
  const onClientError = typeof options.onClientError === 'function' ? options.onClientError : null
  const onShutdown = typeof options.onShutdown === 'function' ? options.onShutdown : null
  const autoShutdownOnInputEnd = options.autoShutdownOnInputEnd !== false

  // Active client records keyed by client stream (ordered for fair round-robin drain)
  const clients = new Map()
  // Clients whose writable side returned false on broadcast and haven't drained yet
  const backpressuredClients = new Set()

  let outputPaused = false
  let waitingForOutputDrain = false
  let inputEnded = false
  let closed = false

  function maybeFinishInputEnd() {
    if (closed || !autoShutdownOnInputEnd || !inputEnded) return
    if (backpressuredClients.size === 0 && !inputReader.isPaused()) {
      shutdown()
    }
  }

  function drainClientsRoundRobin() {
    if (closed || outputPaused) return

    const snapshot = Array.from(clients.values())
    for (let i = 0; i < snapshot.length; i++) {
      const rec = snapshot[i]
      if (!clients.has(rec.stream)) continue

      // Rotate visited client to back of Map for fairness on next drain
      clients.delete(rec.stream)
      clients.set(rec.stream, rec)

      const hadReaderBytes = rec.reader.bufferedBytes > 0
      rec.reader.resume()
      if (outputPaused || closed) return

      if (rec.closed || (rec.ended && !rec.stream.writable)) {
        finalizeClientRemoval(rec)
        continue
      }

      if (!rec.ended) {
        const hasPendingStreamBytes = !hadReaderBytes && rec.stream.readableLength > 0
        rec.stream.resume()
        if (outputPaused || closed) return
        // If this client had unread bytes queued in its stream buffer, let its
        // nextTick data emission run before giving the turn to remaining clients.
        if (hasPendingStreamBytes && i + 1 < snapshot.length) {
          process.nextTick(drainClientsRoundRobin)
          return
        }
      }
    }
  }

  function onOutputDrain() {
    waitingForOutputDrain = false
    if (closed) return
    outputPaused = false
    drainClientsRoundRobin()
  }

  function pauseAllClientsForOutput() {
    outputPaused = true
    for (const rec of clients.values()) {
      rec.reader.pause()
      if (!rec.closed && !rec.ended) {
        rec.stream.pause()
      }
    }
    if (!waitingForOutputDrain) {
      waitingForOutputDrain = true
      output.once('drain', onOutputDrain)
    }
  }

  function releaseClientBackpressure(rec) {
    if (!backpressuredClients.has(rec)) return
    backpressuredClients.delete(rec)
    rec.stream.removeListener('drain', rec.onClientDrain)

    if (backpressuredClients.size === 0 && !closed) {
      inputReader.resume()
      if (backpressuredClients.size === 0 && !closed) {
        if (inputEnded) {
          maybeFinishInputEnd()
        } else {
          input.resume()
        }
      }
    }
  }

  function finalizeClientRemoval(rec) {
    if (!clients.has(rec.stream)) return
    clients.delete(rec.stream)
    rec.stream.removeListener('data', rec.onData)
    rec.stream.removeListener('end', rec.onEnd)
    rec.stream.removeListener('close', rec.onClose)
    rec.stream.removeListener('error', rec.onError)
    releaseClientBackpressure(rec)
  }

  const inputReader = createFrameReader(frame => {
    if (closed) return
    let needsBackpressure = false

    for (const rec of clients.values()) {
      if (rec.closed || rec.stream.destroyed || !rec.stream.writable) continue
      const ok = rec.stream.write(frame)
      if (!ok && !rec.closed && !rec.stream.destroyed) {
        needsBackpressure = true
        if (!backpressuredClients.has(rec)) {
          backpressuredClients.add(rec)
          rec.stream.once('drain', rec.onClientDrain)
        }
      }
    }

    if (needsBackpressure || backpressuredClients.size > 0) {
      inputReader.pause()
      input.pause()
    }
  }, {
    includeHeader: true,
    maxMessageBytes,
    onError: err => {
      if (onError) onError(err)
    }
  })

  function onInputData(chunk) {
    if (closed) return
    inputReader(chunk)
  }

  function onInputEnd() {
    inputEnded = true
    maybeFinishInputEnd()
  }

  function onInputError(err) {
    if (onError) onError(err)
    shutdown()
  }

  function onOutputError(err) {
    if (onError) onError(err)
    shutdown()
  }

  input.on('data', onInputData)
  input.on('end', onInputEnd)
  input.on('error', onInputError)
  output.on('error', onOutputError)

  function attachClient(client) {
    if (closed) {
      client.destroy()
      return
    }

    const rec = {
      stream: client,
      reader: null,
      ended: false,
      closed: false,
      onData: null,
      onEnd: null,
      onClose: null,
      onError: null,
      onClientDrain: null
    }

    rec.onClientDrain = () => releaseClientBackpressure(rec)

    rec.reader = createFrameReader(frame => {
      if (closed || output.destroyed || !output.writable) return
      const ok = output.write(frame)
      if (!ok) {
        pauseAllClientsForOutput()
      }
    }, {
      includeHeader: true,
      maxMessageBytes,
      onError: err => {
        if (onClientError) onClientError(err, client)
        rec.closed = true
        rec.reader.reset()
        finalizeClientRemoval(rec)
        if (!client.destroyed) client.destroy()
      }
    })

    rec.onData = chunk => {
      if (closed) return
      rec.reader(chunk)
    }

    rec.onEnd = () => {
      rec.ended = true
      if (!rec.reader.isPaused() && (rec.closed || !client.writable)) {
        finalizeClientRemoval(rec)
      }
    }

    rec.onClose = () => {
      rec.closed = true
      releaseClientBackpressure(rec)
      // If frames already received from this client are waiting for output drain,
      // keep rec in clients until onOutputDrain flushes them.
      if (!rec.reader.isPaused() || rec.reader.bufferedBytes === 0) {
        finalizeClientRemoval(rec)
      }
    }

    rec.onError = err => {
      if (onClientError) onClientError(err, client)
      rec.closed = true
      rec.reader.reset()
      finalizeClientRemoval(rec)
    }

    clients.set(client, rec)

    if (outputPaused) {
      rec.reader.pause()
      client.pause()
    }

    client.on('data', rec.onData)
    client.on('end', rec.onEnd)
    client.on('close', rec.onClose)
    client.on('error', rec.onError)
  }

  function shutdown() {
    if (closed) return
    closed = true

    input.removeListener('data', onInputData)
    input.removeListener('end', onInputEnd)
    input.removeListener('error', onInputError)
    output.removeListener('drain', onOutputDrain)
    output.removeListener('error', onOutputError)
    waitingForOutputDrain = false
    outputPaused = false

    const active = Array.from(clients.values())
    for (const rec of active) {
      finalizeClientRemoval(rec)
      if (!rec.stream.destroyed) {
        rec.stream.end()
      }
    }
    backpressuredClients.clear()

    if (onShutdown) onShutdown()
  }

  return {
    attachClient,
    shutdown,
    get clientCount() {
      return clients.size
    },
    get isOutputBackpressured() {
      return outputPaused
    },
    get isInputBackpressured() {
      return backpressuredClients.size > 0
    }
  }
}

function startHost(options = {}) {
  const sockPath = options.sockPath || ipcSocketPath()
  const input = options.input || process.stdin
  const output = options.output || process.stdout
  const registerSignals = options.registerSignals !== undefined
    ? options.registerSignals
    : (options.input === undefined && options.output === undefined && options.sockPath === undefined)

  if (process.platform !== 'win32') {
    try { fs.unlinkSync(sockPath) } catch {}
  }

  let server = null
  let shuttingDown = false

  function shutdown() {
    if (shuttingDown) return
    shuttingDown = true
    if (registerSignals) {
      process.removeListener('SIGTERM', shutdown)
      process.removeListener('SIGINT', shutdown)
    }
    bridge.shutdown()
    if (server) {
      try { server.close() } catch {}
    }
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(sockPath) } catch {}
    }
  }

  const bridge = createHostBridge({
    input,
    output,
    maxMessageBytes: options.maxMessageBytes,
    onError: options.onError,
    onClientError: options.onClientError,
    autoShutdownOnInputEnd: options.autoShutdownOnInputEnd,
    onShutdown: shutdown
  })

  server = net.createServer(client => {
    bridge.attachClient(client)
  })

  server.on('error', err => {
    if (options.onError) options.onError(err)
  })

  server.listen(sockPath, options.onListen)

  if (registerSignals) {
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
  }

  return { server, bridge, sockPath, shutdown }
}

module.exports = { startHost, createHostBridge }
