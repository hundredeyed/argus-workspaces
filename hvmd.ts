// Talking to hvmd, the daemon of one hvm host: its HTTP API on its socket, reached as the hvm command line reaches it.
// For `default` that is the socket on this machine; for a remote context, `ssh -T [-p PORT] [-l USER] -- HOST hvm
// dial-stdio --socket 'SOCKET'`, whose stdio is a connection to the socket (tunnel/tunnel.go in hvm). Each request
// gets its own connection; ssh's ControlMaster (in the default ssh options) keeps one ssh session per host for them.
import { spawn } from 'node:child_process'
import http from 'node:http'
import type { IncomingMessage } from 'node:http'
import net from 'node:net'
import { Duplex } from 'node:stream'

import type { HvmContext } from './contexts.ts'

export interface Transport {
  ssh: string // the ssh binary
  sshOptions: string[] // given to ssh before the host
}

// A refusal in Fastify's shape: hvmd's own errors keep its status and message, under a WORKSPACES_ code.
export class HvmdError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.statusCode = statusCode
    this.code = code
  }
}

const CODES = new Map<number, string>([
  [400, 'WORKSPACES_BAD_REQUEST'],
  [403, 'WORKSPACES_FORBIDDEN'],
  [404, 'WORKSPACES_NOT_FOUND'],
  [409, 'WORKSPACES_CONFLICT'],
])

const errorOf = (status: number, message: string): HvmdError =>
  new HvmdError(
    status,
    CODES.get(status) ?? (status >= 500 ? 'WORKSPACES_HVMD_FAILED' : `WORKSPACES_${String(status)}`),
    message,
  )

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`

// A connection to the context's hvmd. A failure to reach it (no socket, ssh refused) surfaces as an 'error' on the
// stream, an HvmdError with status 503.
function dial(context: HvmContext, transport: Transport): Duplex {
  const unreachable = (detail: string) =>
    new HvmdError(503, 'WORKSPACES_UNAVAILABLE', `cannot reach hvmd of context ${context.name}: ${detail}`)
  // The socket on this machine: its errors are named for the context by request().
  if (context.ssh === null) return net.createConnection(context.socket)
  const url = new URL(context.ssh)
  const args = ['-T', ...transport.sshOptions]
  if (url.port !== '') args.push('-p', url.port)
  if (url.username !== '') args.push('-l', decodeURIComponent(url.username))
  args.push('--', url.hostname, 'hvm', 'dial-stdio', '--socket', quote(context.socket))
  const child = spawn(transport.ssh, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-2000)
  })
  // ssh's stdio as one stream: its stdout read, its stdin written, ssh killed when the stream is done with.
  const stream = new Duplex({
    read() {
      child.stdout.resume()
    },
    write(chunk: Buffer, _encoding, done) {
      child.stdin.write(chunk, done)
    },
    final(done) {
      child.stdin.end(done)
    },
    destroy(err, done) {
      child.kill()
      done(err)
    },
  })
  child.stdout.on('data', (chunk: Buffer) => {
    if (!stream.push(chunk)) child.stdout.pause()
  })
  // The stream ends when ssh does, not when its stdout does: a failed ssh closes stdout first, and its exit code and
  // what it printed are the reason to give.
  child.on('error', (err) => stream.destroy(unreachable(err.message)))
  child.on('close', (code) => {
    if (stream.destroyed) return
    if (code !== 0 && code !== null) {
      stream.destroy(unreachable(stderr.trim() === '' ? `ssh exited with ${String(code)}` : stderr.trim()))
    } else stream.push(null)
  })
  return stream
}

export interface RequestOptions {
  signal?: AbortSignal
  method: string
  path: string // the full path, starting /v1/, with its query
  body?: unknown // sent as JSON
  upgrade?: string // an Upgrade token: the answer is the switched connection
}

type Answer = { kind: 'response'; response: IncomingMessage } | { kind: 'upgrade'; socket: Duplex; head: Buffer }

export function request(context: HvmContext, transport: Transport, opts: RequestOptions): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const body = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body))
    const req = http.request({
      signal: opts.signal,
      createConnection: () => dial(context, transport),
      method: opts.method,
      path: opts.path,
      headers: {
        host: 'hvmd',
        ...(body !== undefined && { 'content-type': 'application/json', 'content-length': String(body.length) }),
        ...(opts.upgrade !== undefined && { connection: 'Upgrade', upgrade: opts.upgrade }),
      },
    })
    req.on('response', (response) => {
      resolve({ kind: 'response', response })
    })
    req.on('upgrade', (_response, socket, head) => {
      resolve({ kind: 'upgrade', socket, head })
    })
    req.on('error', (err) => {
      reject(
        err instanceof HvmdError
          ? err
          : new HvmdError(503, 'WORKSPACES_UNAVAILABLE', `hvmd of context ${context.name}: ${err.message}`),
      )
    })
    req.end(body)
  })
}

function readBody(response: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    response.on('data', (chunk: Buffer) => chunks.push(chunk))
    response.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    response.on('error', reject)
  })
}

// hvmd's error answer, { "error": "..." }, as an HvmdError.
export async function failureOf(response: IncomingMessage): Promise<HvmdError> {
  const text = await readBody(response)
  let message = text.trim()
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') {
      message = parsed.error
    }
  } catch {
    // not JSON: the text is the message
  }
  return errorOf(response.statusCode ?? 502, message === '' ? `hvmd answered ${String(response.statusCode)}` : message)
}

// A call whose answer is JSON (or nothing).
export async function call(context: HvmContext, transport: Transport, opts: RequestOptions): Promise<unknown> {
  const answer = await request(context, transport, opts)
  if (answer.kind === 'upgrade') {
    answer.socket.destroy()
    throw new HvmdError(502, 'WORKSPACES_HVMD_FAILED', 'hvmd switched protocols on a plain request')
  }
  const { response } = answer
  if ((response.statusCode ?? 500) >= 400) throw await failureOf(response)
  const text = await readBody(response)
  return text.trim() === '' ? null : (JSON.parse(text) as unknown)
}
