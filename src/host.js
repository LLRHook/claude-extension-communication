const net = require('net')
const fs = require('fs')
const { createFrameReader, ipcSocketPath, DEFAULT_MAX_MESSAGE_BYTES } = require('./protocol')

// Frames go to clients in pieces this size, so progress through a large one shows.
const WRITE_BYTES = 64 * 1024
const STALL_TICKS = 5

function createHostBridge(options = {}) {
  const input = options.input || process.stdin
  const output = options.output || process.stdout
  const maxMessageBytes = options.maxMessageBytes
  const onError = typeof options.onError === 'function' ? options.onError : null
  const onClientError = typeof options.onClientError === 'function' ? options.onClientError : null
  const onShutdown = typeof options.onShutdown === 'function' ? options.onShutdown : null
  const autoShutdownOnInputEnd = options.autoShutdownOnInputEnd !== false

  const drainTimeoutMs = options.drainTimeoutMs ?? 10_000
  if (!Number.isInteger(drainTimeoutMs) || drainTimeoutMs <= 0 || drainTimeoutMs > 0x7fffffff) {
    throw new RangeError('drainTimeoutMs must be a positive 32-bit timer interval')
  }

  // Chrome input pauses while any client has more than this unread. A client
  // that is over it and has read nothing for clientStallMs is disconnected, so
  // a suspended terminal cannot hold up the others for longer than that.
  const maxClientQueueBytes = options.maxClientQueueBytes ?? DEFAULT_MAX_MESSAGE_BYTES
  if (!Number.isSafeInteger(maxClientQueueBytes) || maxClientQueueBytes <= 0) {
    throw new RangeError('maxClientQueueBytes must be a positive integer')
  }
  const clientStallMs = options.clientStallMs ?? 5_000
  if (!Number.isInteger(clientStallMs) || clientStallMs <= 0 || clientStallMs > 0x7fffffff) {
    throw new RangeError('clientStallMs must be a positive 32-bit timer interval')
  }

  // Active client records keyed by client stream (ordered for fair round-robin drain)
  const clients = new Map()

  let outputPaused = false
  let waitingForOutputDrain = false
  let inputPaused = false
  let inputEnded = false
  let closed = false
  let pendingOutput = 0
  let releaseLateOutput
  let drainTimer
  let stallTimer

  function finishing() {
    return autoShutdownOnInputEnd && inputEnded
  }

  function maybeFinishInputEnd() {
    if (closed || !finishing() || outputPaused || inputPaused || pendingOutput) return
    for (const rec of clients.values()) {
      if (rec.queuedBytes > 0) return
      if (rec.reader.isPaused() && rec.reader.bufferedBytes > 0) return
    }
    shutdown()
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

      if (!rec.ended && !finishing()) {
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
    maybeFinishInputEnd()
  }

  // A forced stop cannot cancel an in-flight write on someone else's
  // stream. Keep a small listener until its last callback or close event.
  function guardLateWrite(stream) {
    function release() {
      stream.removeListener('error', release)
      stream.removeListener('close', release)
    }
    stream.once('error', release)
    stream.once('close', release)
    return release
  }

  function onOutputWritten(error) {
    pendingOutput--
    if (closed) {
      if (pendingOutput === 0 && releaseLateOutput) {
        if (error) setImmediate(releaseLateOutput)
        else releaseLateOutput()
      }
      return
    }
    // On failure Node reports the write callback before the error event.
    if (error) return
    maybeFinishInputEnd()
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

  function finalizeClientRemoval(rec) {
    if (!clients.has(rec.stream)) return
    clients.delete(rec.stream)
    discardQueue(rec)
    if (rec.pending && !rec.stream.closed) rec.releaseLate = guardLateWrite(rec.stream)
    rec.stream.removeListener('data', rec.onData)
    rec.stream.removeListener('end', rec.onEnd)
    rec.stream.removeListener('close', rec.onClose)
    rec.stream.removeListener('error', rec.onError)
    updateInputFlow()
    maybeFinishInputEnd()
  }

  function dropClient(rec, err) {
    if (onClientError) onClientError(err, rec.stream)
    rec.closed = true
    rec.reader.reset()
    finalizeClientRemoval(rec)
    if (!rec.stream.destroyed) rec.stream.destroy()
  }

  function discardQueue(rec) {
    rec.queue = []
    rec.queueHead = 0
    rec.queuedBytes = 0
  }

  // Keep at most about WRITE_BYTES inside the stream. Node may hand everything
  // it holds to the system as one write, which hides progress until the end.
  function writeQueued(rec, limit = WRITE_BYTES) {
    if (!rec.stream.writable) {
      // It is closing. Only writes already in the stream can still finish.
      discardQueue(rec)
      rec.queuedBytes = rec.writingBytes
      return
    }
    while (rec.queueHead < rec.queue.length && rec.writingBytes < limit) {
      const frame = rec.queue[rec.queueHead]
      const piece = frame.length > WRITE_BYTES ? frame.subarray(0, WRITE_BYTES) : frame
      if (piece.length < frame.length) {
        rec.queue[rec.queueHead] = frame.subarray(WRITE_BYTES)
      } else {
        rec.queue[rec.queueHead++] = undefined
        if (rec.queueHead === rec.queue.length) {
          rec.queue = []
          rec.queueHead = 0
        } else if (rec.queueHead >= 1024 && rec.queueHead * 2 >= rec.queue.length) {
          rec.queue = rec.queue.slice(rec.queueHead)
          rec.queueHead = 0
        }
      }
      rec.pending++
      rec.writingBytes += piece.length
      rec.stream.write(piece, error => onClientWritten(rec, piece.length, error))
    }
  }

  function onClientWritten(rec, length, error) {
    rec.pending--
    rec.writingBytes -= length
    if (closed || !clients.has(rec.stream)) {
      if (rec.pending === 0 && rec.releaseLate) {
        if (error) setImmediate(rec.releaseLate)
        else rec.releaseLate()
      }
      return
    }
    // The error or close event that follows removes the client.
    if (error || rec.closed) return
    rec.queuedBytes -= length
    rec.idleTicks = 0
    writeQueued(rec)
    endIfSent(rec)
    updateInputFlow()
    maybeFinishInputEnd()
  }

  // The client has stopped sending. Close our side once its queue is sent.
  function endIfSent(rec) {
    if (rec.endsWithPeer && rec.ended && rec.queuedBytes === 0 && rec.stream.writable) rec.stream.end()
  }

  function updateInputFlow() {
    if (closed) return
    let full = false
    for (const rec of clients.values()) {
      if (rec.queuedBytes > maxClientQueueBytes) full = true
    }
    if (full === inputPaused) return
    inputPaused = full
    if (full) {
      inputReader.pause()
      input.pause()
      return
    }
    // Frames already buffered go first. They can fill a client again.
    inputReader.resume()
    if (closed || inputPaused) return
    if (inputEnded) maybeFinishInputEnd()
    else input.resume()
  }

  function dropIfStalled(rec) {
    if (rec.queuedBytes <= maxClientQueueBytes || rec.idleTicks < STALL_TICKS) return
    const err = new Error('Client stopped reading and was disconnected')
    err.code = 'ERR_BRIDGE_CLIENT_STALLED'
    dropClient(rec, err)
  }

  // Count ticks, not clock time. After the computer sleeps or the host is busy,
  // a healthy client still gets time to read.
  function onStallTick() {
    let waiting = false
    for (const rec of clients.values()) {
      if (rec.queuedBytes === 0) continue
      waiting = true
      rec.idleTicks++
      dropIfStalled(rec)
      if (closed) return
    }
    if (!waiting) {
      clearInterval(stallTimer)
      stallTimer = undefined
    }
  }

  const inputReader = createFrameReader(frame => {
    if (closed) return
    for (const rec of clients.values()) {
      if (rec.closed || rec.stream.destroyed || !rec.stream.writable) continue
      if (rec.endsWithPeer && rec.ended) continue
      if (rec.queuedBytes === 0) rec.idleTicks = 0
      rec.queue.push(frame)
      rec.queuedBytes += frame.length
      writeQueued(rec)
      dropIfStalled(rec)
      if (closed) return
      if (!stallTimer) stallTimer = setInterval(onStallTick, Math.ceil(clientStallMs / STALL_TICKS))
    }
    updateInputFlow()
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
    if (closed || inputEnded) return
    inputEnded = true
    if (!autoShutdownOnInputEnd) return
    // Freeze ingress. Readers may still own complete frames from a single
    // coalesced data event. Drain those frames without resuming the sources.
    for (const rec of clients.values()) rec.stream.pause()
    maybeFinishInputEnd()
    if (!closed) {
      drainTimer = setTimeout(() => {
        const error = new Error('Timed out draining accepted frames after input ended')
        error.code = 'ERR_BRIDGE_DRAIN_TIMEOUT'
        onOutputError(error)
      }, drainTimeoutMs)
    }
  }

  function onInputError(err) {
    if (onError) onError(err)
    shutdown()
  }

  function onOutputError(err) {
    if (closed) return
    try {
      if (onError) onError(err)
    } finally {
      shutdown()
    }
  }

  function onOutputClose() {
    if (closed) return
    if (pendingOutput || outputPaused) {
      onOutputError(new Error('Output closed before accepted frames were written'))
    } else {
      shutdown()
    }
  }

  input.on('data', onInputData)
  input.on('end', onInputEnd)
  input.on('error', onInputError)
  output.on('error', onOutputError)
  output.on('close', onOutputClose)

  function attachClient(client) {
    if (closed || finishing()) {
      client.destroy()
      return
    }

    const rec = {
      stream: client,
      reader: null,
      ended: false,
      closed: false,
      endsWithPeer: client.allowHalfOpen === false,
      onData: null,
      onEnd: null,
      onClose: null,
      onError: null,
      pending: 0,
      writingBytes: 0,
      queue: [],
      queueHead: 0,
      queuedBytes: 0,
      idleTicks: 0
    }

    rec.reader = createFrameReader(frame => {
      if (closed || output.destroyed || !output.writable) return
      pendingOutput++
      const ok = output.write(frame, onOutputWritten)
      if (!ok) {
        pauseAllClientsForOutput()
      }
    }, {
      includeHeader: true,
      maxMessageBytes,
      onError: err => dropClient(rec, err)
    })

    rec.onData = chunk => {
      if (closed || finishing()) return
      rec.reader(chunk)
    }

    rec.onEnd = () => {
      rec.ended = true
      if (!rec.reader.isPaused() && (rec.closed || !client.writable)) {
        finalizeClientRemoval(rec)
        return
      }
      endIfSent(rec)
    }

    rec.onClose = () => {
      rec.closed = true
      discardQueue(rec)
      updateInputFlow()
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

    // Node would close our side at once and cut off frames still in the queue.
    if (rec.endsWithPeer) client.allowHalfOpen = true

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
    clearTimeout(drainTimer)
    clearInterval(stallTimer)

    input.removeListener('data', onInputData)
    input.removeListener('end', onInputEnd)
    input.removeListener('error', onInputError)
    output.removeListener('drain', onOutputDrain)
    output.removeListener('close', onOutputClose)
    output.removeListener('error', onOutputError)
    if (pendingOutput && !output.closed) releaseLateOutput = guardLateWrite(output)
    waitingForOutputDrain = false
    outputPaused = false

    const active = Array.from(clients.values())
    for (const rec of active) {
      // Give the stream everything accepted so far, then end it.
      writeQueued(rec, Infinity)
      finalizeClientRemoval(rec)
      if (!rec.stream.destroyed) {
        rec.stream.end()
      }
    }
    if (onShutdown) onShutdown()
  }

  return {
    attachClient,
    shutdown,
    get clientCount() {
      return clients.size
    },
    get isInputBackpressured() {
      return inputPaused
    },
    get isOutputBackpressured() {
      return outputPaused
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
    maxClientQueueBytes: options.maxClientQueueBytes,
    clientStallMs: options.clientStallMs,
    drainTimeoutMs: options.drainTimeoutMs,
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
