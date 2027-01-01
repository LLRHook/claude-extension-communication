const os = require('os')
const path = require('path')

const frames = require('./frames')

let nextId = 1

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

module.exports = {
  ...frames,
  ipcSocketPath,
  rpc,
  rpcResult,
  rpcError,
  rpcNotify
}
