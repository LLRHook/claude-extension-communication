# Frame Lines

Keep JSON values intact when moving from a line-oriented file to length-prefixed records.
The input `{"id":18446744073709551617,"amount":2.00}` comes back with the same digits.
You can use these files in Node without a browser, extension, remote account or dependencies.

## Try it on two records

Use a current Node.js LTS release. From this directory, create a UTF-8 file called
`sample.jsonl` with these two lines.

```jsonl
{"id":18446744073709551617,"amount":2.00}
{"note":"雪","choice":null}
```

```sh
node cli.js encode sample.jsonl saved.frames
node cli.js decode saved.frames restored.jsonl
```

Both commands require a **new** destination. They write to a temporary sibling, then
link the completed file at the destination. The filesystem must support hard links.
On failure, check the record number printed to standard error. A missing source,
truncated input, write error or duplicate destination cannot replace an existing file.

Run `npm pack --ignore-scripts` in this directory to build a small local package.
The executable in that package is named `frame-lines`. No publication is needed.
With no paths each command streams from stdin to stdout. Use binary-safe pipes.
A failed pipe may already have passed earlier pages to its consumer. Prefer file
paths when the next step needs an all-or-nothing result.

## Use the file converters from Node

```js
const { pipeline } = require('node:stream/promises')
const { createReadStream, createWriteStream } = require('node:fs')
const { decodeLines } = require('@llrhook/frame-lines/lines')

pipeline(
  createReadStream('saved.frames'),
  source => decodeLines(source, { maxMessageBytes: 1024 * 1024 }),
  createWriteStream('rows.jsonl', { flags: 'wx' })
).catch(err => {
  process.exitCode = 1
  console.error(err.message)
})
```

`encodeLines` and `decodeLines` are async generators of byte chunks. Both validate
each JSON value and preserve its source bytes, including escapes, whitespace,
member order, duplicate keys and number spellings. They never serialize a parsed
number back into the output. A downstream consumer may interpret those values
differently. Use a parser appropriate for your data.

- [JSON Lines](https://jsonlines.org/) uses UTF-8 and one value per line. Blank lines,
  byte order marks and invalid UTF-8 fail. LF and CRLF are accepted. A final line
  terminator is optional. An empty file produces an empty file.
- Each frame holds one nonempty UTF-8 JSON value after a four-byte unsigned
  **little-endian** count of the body bytes. The header carries no other metadata.
  Decoding turns raw CR and LF between tokens into spaces and appends one LF per
  record. Escaped newlines in strings remain untouched.
- The file converters accept a per-record limit of 1 byte to 64 MiB, defaulting
  to 64 MiB. A record and its parsed value have to fit in memory. Keep input
  chunks moderate and lower the limit when handling small records.
- This format specifies a byte order. [Chrome native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
  uses native byte order and different size limits in each direction. These file
  limits describe the converter alone.

## Use the low-level reader

```js
const { encodeNative, createMessageReader } = require('@llrhook/frame-lines')
const read = createMessageReader(value => console.log(value))
const buf = encodeNative({ name: 'Lumière' })
read(buf.subarray(0, 2))
read(buf.subarray(2))
if (read.bufferedBytes) throw new Error('Incomplete frame')
```

`encodeNative` takes a JavaScript value. `decodeNative` accepts a buffer and returns
`{ messages, remainder }`. Both use JavaScript JSON semantics. For exact numeric
spellings use the file converters. For binary framing, `createFrameReader` gives
you the body bytes or the entire frame with `{ includeHeader: true }`. This reader
does no JSON validation. Pass buffers or byte arrays and keep them immutable.

Readers expose `pause()`, `resume()`, `isPaused()`, `reset()` and `bufferedBytes`.
When pausing, stop supplying input too. Check the unread count at EOF. By default
reader errors throw. If you pass an `onError` callback, treat an over-limit header
as a failed stream and discard the rest. There is no synchronization marker.
