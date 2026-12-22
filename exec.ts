// A command run in a workspace: POST /v1/workspaces/{name}/exec with an ExecRequest body and "Upgrade: hvm-exec/2",
// then frames both ways (agent/wire/wire.go in hvm): [type u8][length u32 big-endian][payload], control payloads
// JSON, stream payloads bytes. The agent grants stdin with Credit frames (256 KiB at first, more as the command reads);
// no more stdin than granted is ever in flight. The command ends with Exit (its code) or Error (why it could not run).
import type { Duplex } from 'node:stream'

import type { HvmContext } from './contexts.ts'
import { failureOf, request } from './hvmd.ts'
import type { Transport } from './hvmd.ts'

const STDIN = 3
const STDIN_EOF = 4
const STDOUT = 5
const STDERR = 6
const EXIT = 7
const ERROR = 8
const RESIZE = 11
const CREDIT = 12

const HEADER = 5
const MAX_PAYLOAD = 2 << 20
const CHUNK = 64 << 10

export interface ExecRequest {
  argv: string[]
  user: string // "" for the workspace's default user
  dir: string // "" for the workdir of hvm.yaml, else the image's, else the home
  pty?: boolean
  term?: string
  rows?: number
  cols?: number
  env?: string[] // NAME=value, in order
}

export interface ExecHandlers {
  stdout(bytes: Buffer): void
  stderr(bytes: Buffer): void
  // The command ended: its exit code, or why it could not run or finish (code null).
  end(result: { code: number | null; error: string | null }): void
}

export interface ExecSession {
  write(bytes: Buffer): void
  eof(): void
  resize(rows: number, cols: number): void
  close(): void
}

function frame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(HEADER)
  head.writeUInt8(type, 0)
  head.writeUInt32BE(payload.length, 1)
  return Buffer.concat([head, payload])
}

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value))

// One field of a frame's JSON payload, undefined when it is not there or the payload is not JSON.
function field(payload: Buffer, key: string): unknown {
  try {
    const value: unknown = JSON.parse(payload.toString('utf8'))
    if (typeof value !== 'object' || value === null) return undefined
    const got: unknown = Reflect.get(value, key)
    return got
  } catch {
    return undefined
  }
}

// Starts the command and resolves once hvmd switched to the frame stream; refuses with hvmd's error otherwise.
export async function startExec(
  context: HvmContext,
  transport: Transport,
  name: string,
  exec: ExecRequest,
  handlers: ExecHandlers,
  signal?: AbortSignal,
  owner?: number,
): Promise<ExecSession> {
  const answer = await request(context, transport, {
    method: 'POST',
    path: `/v1/workspaces/${encodeURIComponent(name)}/exec` + (owner === undefined ? '' : '?owner=' + String(owner)),
    body: exec,
    upgrade: 'hvm-exec/2',
    signal,
  })
  if (answer.kind === 'response') throw await failureOf(answer.response)
  const socket: Duplex = answer.socket
  let credit = 0
  const queued: Buffer[] = []
  let eofAsked = false
  let eofSent = false
  let ended = false
  const finish = (result: { code: number | null; error: string | null }) => {
    if (ended) return
    ended = true
    handlers.end(result)
    socket.destroy()
  }
  // Stdin goes out in chunks of at most 64 KiB, as far as the credit reaches; EOF once all of it is out.
  const flush = () => {
    while (queued.length > 0 && credit > 0) {
      const head = queued[0]
      if (head === undefined) break
      const piece = head.subarray(0, Math.min(CHUNK, credit))
      if (piece.length === head.length) queued.shift()
      else queued[0] = head.subarray(piece.length)
      credit -= piece.length
      socket.write(frame(STDIN, piece))
    }
    if (eofAsked && !eofSent && queued.length === 0) {
      eofSent = true
      socket.write(frame(STDIN_EOF))
    }
  }
  let buffer = answer.head
  const read = () => {
    while (buffer.length >= HEADER) {
      const type = buffer.readUInt8(0)
      const length = buffer.readUInt32BE(1)
      if (length > MAX_PAYLOAD) {
        finish({ code: null, error: `a frame of ${String(length)} bytes` })
        return
      }
      if (buffer.length < HEADER + length) return
      const payload = Buffer.from(buffer.subarray(HEADER, HEADER + length))
      buffer = buffer.subarray(HEADER + length)
      if (type === STDOUT) handlers.stdout(payload)
      else if (type === STDERR) handlers.stderr(payload)
      else if (type === CREDIT) {
        const bytes = field(payload, 'bytes')
        if (typeof bytes === 'number' && bytes > 0) credit += bytes
        flush()
      } else if (type === EXIT) {
        const code = field(payload, 'code')
        finish({ code: typeof code === 'number' ? code : null, error: null })
      } else if (type === ERROR) {
        const message = field(payload, 'message')
        finish({ code: null, error: typeof message === 'string' ? message : 'the command failed' })
      }
    }
  }
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    read()
  })
  socket.on('close', () => {
    finish({ code: null, error: 'the connection to the workspace ended before the command did' })
  })
  socket.on('error', () => {
    // 'close' follows
  })
  read()
  return {
    write: (bytes) => {
      if (ended || eofAsked || bytes.length === 0) return
      queued.push(bytes)
      flush()
    },
    eof: () => {
      eofAsked = true
      if (!ended) flush()
    },
    resize: (rows, cols) => {
      if (!ended) socket.write(frame(RESIZE, json({ rows, cols })))
    },
    close: () => {
      finish({ code: null, error: 'closed' })
    },
  }
}

export interface ExecResult {
  code: number | null // null when it did not finish: timedOut, or the error says why
  stdout: string
  stderr: string
  timedOut: boolean
  truncated: boolean // stdout or stderr went over MAX_OUTPUT and was cut
  error?: string
}

const MAX_OUTPUT = 8 << 20

// Runs a command to its end, feeding it stdin, and gives back what it wrote. A command still running after timeoutMs
// is cut off: the agent ends its session.
export async function runExec(
  context: HvmContext,
  transport: Transport,
  name: string,
  exec: ExecRequest,
  opts: { stdin?: Buffer; timeoutMs?: number; signal?: AbortSignal; maxOutputBytes?: number; owner?: number },
): Promise<ExecResult> {
  const out: Buffer[] = []
  const err: Buffer[] = []
  let sizes = { out: 0, err: 0 }
  let truncated = false
  const keep = (into: Buffer[], key: 'out' | 'err') => (bytes: Buffer) => {
    const room = (opts.maxOutputBytes ?? MAX_OUTPUT) - sizes[key]
    if (bytes.length > room) truncated = true
    if (room <= 0) return
    into.push(bytes.subarray(0, room))
    sizes = { ...sizes, [key]: sizes[key] + Math.min(room, bytes.length) }
  }
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; error: string | null }>()
  const session = await startExec(
    context,
    transport,
    name,
    exec,
    {
      stdout: keep(out, 'out'),
      stderr: keep(err, 'err'),
      end: resolve,
    },
    opts.signal,
    opts.owner,
  )
  if (opts.stdin !== undefined) session.write(opts.stdin)
  session.eof()
  const cut = { timedOut: false }
  const timer =
    opts.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          cut.timedOut = true
          session.close()
        }, opts.timeoutMs)
  const abort = () => {
    session.close()
  }
  if (opts.signal?.aborted) abort()
  else opts.signal?.addEventListener('abort', abort, { once: true })
  const result = await promise
  opts.signal?.removeEventListener('abort', abort)
  clearTimeout(timer)
  const { timedOut } = cut
  return {
    code: timedOut ? null : result.code,
    stdout: Buffer.concat(out).toString('utf8'),
    stderr: Buffer.concat(err).toString('utf8'),
    timedOut,
    truncated,
    ...(result.error !== null && !timedOut && { error: result.error }),
  }
}
