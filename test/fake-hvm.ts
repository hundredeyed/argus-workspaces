// A small hvm for the workspaces module's tests:
// - hvmd: its HTTP API on a Unix socket, with a workspace `demo`, snapshots, a streamed start, errors in hvmd's
//   { "error": ... } shape, and exec over "Upgrade: hvm-exec/2" with the frames of hvm's agent/wire ([type u8]
//   [length u32 BE][payload]) and stdin credit;
// - ssh: a script that does what `ssh -T ... -- HOST hvm dial-stdio --socket 'SOCKET'` does, joining its stdio to the
//   socket, and records its arguments;
// - hvm: a script standing in for the command line (apply, secrets, context), recording what it was given and the
//   files beside hvm.yaml, and keeping a contexts file.
import fs from 'node:fs'
import http from 'node:http'
import type net from 'node:net'
import path from 'node:path'

const STDIN = 3
const STDIN_EOF = 4
const STDOUT = 5
const STDERR = 6
const EXIT = 7
const ERROR = 8
const RESIZE = 11
const CREDIT = 12

const frame = (type: number, payload: Buffer | string = Buffer.alloc(0)): Buffer => {
  const body = Buffer.from(payload)
  const head = Buffer.alloc(5)
  head.writeUInt8(type, 0)
  head.writeUInt32BE(body.length, 1)
  return Buffer.concat([head, body])
}

export interface FakeHvmd {
  socket: string
  requests: { method: string; url: string; body: unknown }[]
  execs: ExecRequest[]
  resizes: { rows: number; cols: number }[]
  closedExecs: number // exec connections that have closed
  stallProbe?: boolean
  close(): Promise<void>
}

const workspace = (state: string) => ({
  id: 'f3a9c2e1',
  name: 'demo',
  state,
  last_error: '',
  vcpus: 2,
  memory_mib: 2048,
  disk_gib: 10,
  data_mount: '/home',
  data_gib: 10,
  address: '172.16.0.10/30',
  default_user: 'dev',
  create_pending: false,
  data_create_pending: false,
})

const snapshot = { label: 'before', source: 'demo', state: 'ready', size_gib: 20, created_at: '2026-11-24T11:00:00Z' }

interface ExecRequest {
  argv: string[]
  user: string
  dir: string
  env?: string[]
  pty?: boolean
}

const json = (res: http.ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

export async function fakeHvmd(socket: string): Promise<FakeHvmd> {
  fs.mkdirSync(path.dirname(socket), { recursive: true })
  fs.rmSync(socket, { force: true })
  let state = 'running'
  const fake: FakeHvmd = {
    socket,
    requests: [],
    execs: [],
    resizes: [],
    closedExecs: 0,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve()
        })
        server.closeAllConnections()
      }),
  }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://hvmd')
      fake.requests.push({ method: req.method ?? '', url: req.url ?? '', body: text === '' ? null : JSON.parse(text) })
      const route = `${req.method ?? ''} ${url.pathname}`
      const missing = () => {
        json(res, 404, { error: `no such workspace: ${url.pathname.split('/')[3] ?? ''}` })
      }
      if (route === 'GET /v1/version') {
        json(res, 200, { hvmd: 'v0.7.0', firecracker: 'v1.13.1', kernel: '6.1.141' })
        return
      }
      if (route === 'GET /v1/workspaces') {
        json(res, 200, [workspace(state)])
        return
      }
      if (route === 'GET /v1/workspaces/demo') {
        json(res, 200, workspace(state))
        return
      }
      if (route === 'POST /v1/workspaces/demo/start') {
        state = 'running'
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.write(`${JSON.stringify({ log: 'hvm: on_start 1/1: true' })}\n`)
        return res.end(`${JSON.stringify({ workspace: workspace(state) })}\n`)
      }
      if (route === 'POST /v1/workspaces/demo/stop') {
        state = 'stopped'
        json(res, 200, workspace(state))
        return
      }
      if (route === 'POST /v1/workspaces/demo/suspend') {
        state = 'suspended'
        json(res, 200, workspace(state))
        return
      }
      if (route === 'POST /v1/workspaces/demo/restore') {
        json(res, 200, workspace(state))
        return
      }
      if (route === 'DELETE /v1/workspaces/demo') {
        if (state === 'running' && url.searchParams.get('force') !== 'true') {
          json(res, 409, { error: 'wrong workspace state: workspace is running' })
          return
        }
        res.writeHead(204)
        return res.end()
      }
      if (route === 'GET /v1/workspaces/demo/logs') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end('[  OK  ] Started hvm-agent.service.\n')
      }
      if (route === 'GET /v1/snapshots') {
        json(res, 200, [snapshot])
        return
      }
      if (route === 'POST /v1/snapshots') {
        json(res, 200, snapshot)
        return
      }
      if (route === 'DELETE /v1/snapshots/before') {
        res.writeHead(204)
        return res.end()
      }
      if (route === 'POST /v1/snapshots/before/clone') {
        json(res, 200, { ...workspace('stopped'), name: 'copy' })
        return
      }
      missing()
    })
  })

  // exec: the body (an ExecRequest) comes before the switch; then frames.
  server.on('upgrade', (req: http.IncomingMessage, conn: net.Socket, head: Buffer) => {
    const session: { buffer: Buffer; request: ExecRequest | null; program: string } = {
      buffer: head,
      request: null,
      program: '',
    }
    const frames = () => {
      for (;;) {
        const { buffer } = session
        if (session.request === null || buffer.length < 5) return
        const type = buffer.readUInt8(0)
        const size = buffer.readUInt32BE(1)
        if (buffer.length < 5 + size) return
        const payload = buffer.subarray(5, 5 + size)
        session.buffer = buffer.subarray(5 + size)
        if (type === STDIN) conn.write(frame(STDOUT, payload))
        else if (type === STDIN_EOF && session.program !== 'sleep') conn.end(frame(EXIT, JSON.stringify({ code: 0 })))
        else if (type === RESIZE)
          fake.resizes.push(JSON.parse(payload.toString('utf8')) as { rows: number; cols: number })
      }
    }
    // Node's server reads an upgrade request's body into req; what follows it on the connection is head.
    const onBody = (text: string) => {
      const request = JSON.parse(text) as ExecRequest
      session.request = request
      fake.execs.push(request)
      if (fake.stallProbe && request.argv[0] === '/bin/df') return
      if (req.url?.startsWith('/v1/workspaces/demo/') !== true) {
        const body = '{"error":"no such workspace: nope"}'
        conn.end(
          `HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\ncontent-length: ${String(body.length)}\r\n\r\n${body}`,
        )
        return
      }
      conn.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: hvm-exec/2\r\n\r\n')
      conn.write(frame(CREDIT, JSON.stringify({ bytes: 256 * 1024 })))
      // sh -c LINE is taken as LINE's words.
      const shell = request.argv[0] === 'sh' && request.argv[1] === '-c'
      const [program = '', ...args] = shell ? (request.argv[2] ?? '').split(' ') : request.argv
      session.program = program
      if (program === '/bin/df') {
        conn.write(
          frame(
            STDOUT,
            'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda 10000 4000 5500 43% /\n/dev/vdb 10000 8075 1425 85% /home\n',
          ),
        )
        conn.end(frame(EXIT, JSON.stringify({ code: 0 })))
      } else if (program === 'echo') {
        conn.write(frame(STDOUT, `${args.join(' ')}\n`))
        conn.end(frame(EXIT, JSON.stringify({ code: 0 })))
      } else if (program === 'fail') {
        conn.write(frame(STDERR, 'boom\n'))
        conn.end(frame(EXIT, JSON.stringify({ code: 3 })))
      } else if (program === 'broken') {
        conn.end(frame(ERROR, JSON.stringify({ message: 'exec: "broken": executable file not found in $PATH' })))
      }
      // `cat` echoes its stdin as it comes and exits at EOF; `sleep` does nothing until the connection ends.
      frames()
    }
    conn.on('data', (chunk: Buffer) => {
      session.buffer = Buffer.concat([session.buffer, chunk])
      frames()
    })
    conn.on('error', () => {})
    conn.on('close', () => {
      fake.closedExecs += 1
    })
    // Node's HTTP server keeps a connection half open when the client ends it; hvmd closes it.
    conn.on('end', () => conn.end())
    const body: Buffer[] = []
    req.on('data', (chunk: Buffer) => body.push(chunk))
    req.on('end', () => {
      onBody(Buffer.concat(body).toString('utf8'))
    })
  })
  await new Promise<void>((resolve) => server.listen(socket, resolve))
  return fake
}

// The fake ssh: records its arguments as a JSON line in $FAKE_SSH_LOG, then joins stdio to the socket named after
// --socket (single-quoted, as hvm and the module quote it). $FAKE_SSH_FAIL makes it fail as ssh does.
export const FAKE_SSH = `#!/usr/bin/env node
const fs = require('node:fs')
const net = require('node:net')
const args = process.argv.slice(2)
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(args) + '\\n')
if (process.env.FAKE_SSH_FAIL) {
  process.stderr.write('ssh: connect to host box port 22: Connection refused\\n')
  process.exit(255)
}
const socket = args[args.indexOf('--socket') + 1].replace(/^'|'$/g, '')
const conn = net.createConnection(socket)
process.stdin.pipe(conn)
conn.pipe(process.stdout)
conn.on('close', () => process.exit(0))
conn.on('error', (err) => { process.stderr.write(String(err.message) + '\\n'); process.exit(1) })
`

// The fake hvm command line. apply and secrets: record argv, the files beside hvm.yaml with their modes, then print
// a plan; a YAML naming "fails" ends with exit 1. context use/add/rm: keep $FAKE_HVM_CONTEXTS, a contexts file.
export const FAKE_HVM = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const log = (entry) => fs.appendFileSync(process.env.FAKE_HVM_LOG, JSON.stringify(entry) + '\\n')
if (args[0] === 'context') {
  const file = process.env.FAKE_HVM_CONTEXTS
  const text = fs.readFileSync(file, 'utf8')
  const names = [...text.matchAll(/^    ([a-z][a-z0-9-]*):$/gm)].map((m) => m[1])
  const [, verb, name, url] = args
  log({ argv: args })
  if (verb === 'use') {
    if (name !== 'default' && !names.includes(name)) { process.stderr.write('hvm: unknown context "' + name + '"\\n'); process.exit(1) }
    fs.writeFileSync(file, text.replace(/^current: .*$/m, 'current: ' + name))
  } else if (verb === 'add') {
    fs.writeFileSync(file, text + '    ' + name + ':\\n        ssh: ' + url + '\\n        socket: /run/hvm/hvmd.sock\\n')
  } else if (verb === 'rm') {
    if (!names.includes(name)) { process.stderr.write('hvm: unknown context "' + name + '"\\n'); process.exit(1) }
    fs.writeFileSync(file, text.replace(new RegExp('^    ' + name + ':\\\\n(        .*\\\\n)*', 'm'), ''))
  }
  process.exit(0)
}
const dir = process.cwd()
const files = {}
for (const name of fs.readdirSync(dir)) {
  const full = path.join(dir, name)
  files[name] = { mode: (fs.statSync(full).mode & 0o777).toString(8), text: fs.readFileSync(full, 'utf8') }
}
log({ argv: args, dir, files })
const yaml = files['hvm.yaml'] ? files['hvm.yaml'].text : ''
process.stdout.write('plan for demo:\\n  create: no such workspace\\n')
process.stderr.write('hvm: a line on stderr\\n')
if (yaml.includes('fails')) { process.stderr.write('hvm: apply stopped at create\\n'); process.exit(1) }
process.stdout.write('applied demo\\n')
`
