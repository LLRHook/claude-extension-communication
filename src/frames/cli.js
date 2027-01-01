#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const { link, open, unlink } = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pipeline } = require('node:stream/promises')
const { encodeLines, decodeLines } = require('./lines')

const help = [
  'frame-lines encode [INPUT.jsonl OUTPUT.frames]',
  'frame-lines decode [INPUT.frames OUTPUT.jsonl]',
  '',
  'Give both paths to create a new file. Existing files are never replaced.',
  'Without paths, reads stdin and writes stdout. Use a binary-safe pipe.',
  'Each record must contain UTF-8 JSON and fit in 64 MiB.'
].join('\n')

async function writeNew(input, target, convert) {
  // Stage in the same directory. A hard link publishes the complete result
  // only if the target is still absent, even with two concurrent writers.
  const temp = path.join(path.dirname(target), '.frame-lines-' + randomUUID() + '.tmp')
  const handle = await open(temp, 'wx', 0o600)
  try {
    await pipeline(fs.createReadStream(input), convert, handle.createWriteStream())
    await link(temp, target)
  } finally {
    await handle.close()
    await unlink(temp)
  }
}

async function main([mode, ...args]) {
  if (mode === '--help' || mode === '-h') return console.log(help)
  const convert = mode === 'encode' ? encodeLines : mode === 'decode' ? decodeLines : null
  if (!convert || ![0, 2].includes(args.length)) throw new Error(help)
  if (args.length) return writeNew(args[0], args[1], convert)
  if (mode === 'encode' && process.stdout.isTTY) {
    throw new Error('Binary output needs an output file or a pipe')
  }
  await pipeline(process.stdin, convert, process.stdout)
}

main(process.argv.slice(2)).catch(err => {
  const text = err.code === 'EEXIST' ? 'Output already exists' : err.message
  console.error('frame-lines: ' + text)
  process.exitCode = 1
})
