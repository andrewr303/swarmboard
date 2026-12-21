// Decoding of CLI text input (stdin, `--file`, `--data`). On POSIX the bytes are decoded as UTF-8 exactly as before. On
// win32, where Windows PowerShell 5.1 prepends a UTF-8 BOM to every native-command pipe and writes UTF-16LE for `>` and
// `Out-File`, a leading UTF-8 BOM is dropped and a UTF-16 BOM selects UTF-16 decoding.
import * as fs from 'node:fs'
import { clientError } from '../client/errors.ts'

const UTF16_HINT = 're-save the input as UTF-8 (PowerShell: Set-Content -Encoding utf8, or pipe from pwsh 7)'

/** Decodes input bytes to text. `platform` defaults to the running OS; only 'win32' enables BOM handling. */
export function decodeTextInput(bytes: Uint8Array, platform: NodeJS.Platform = process.platform): string {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (platform !== 'win32') return buf.toString('utf8')
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8')
  const le = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe
  const be = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff
  if (!le && !be) return buf.toString('utf8')
  const kind = le ? 'UTF-16LE' : 'UTF-16BE'
  const body = Buffer.from(buf.subarray(2))
  if (body.length % 2 !== 0) {
    throw clientError('invalid_request', `input starts with a ${kind} byte order mark but is not valid ${kind} (odd byte count)`, {
      hint: UTF16_HINT,
    })
  }
  if (be) body.swap16()
  const text = body.toString('utf16le')
  if (!text.isWellFormed()) {
    throw clientError('invalid_request', `input starts with a ${kind} byte order mark but is not valid ${kind} (unpaired surrogate)`, {
      hint: UTF16_HINT,
    })
  }
  return text
}

/** Reads a user-supplied text file through `decodeTextInput`. File-system errors propagate unchanged. */
export function readTextInputFile(filePath: string, platform: NodeJS.Platform = process.platform): string {
  return decodeTextInput(fs.readFileSync(filePath), platform)
}
