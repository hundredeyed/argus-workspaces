// The workspaces module: hvm's workspaces, Firecracker microVMs built from a Dockerfile, on any host hvm knows (its
// contexts). Every request names its context with ?context=, else hvm's current one is used. hvmd's API is reached as
// the hvm command line reaches it, over ssh; what only the command line does (apply, secrets, the contexts file) is
// done by running it here.
import { STATUS_CODES } from 'node:http'
import { PassThrough } from 'node:stream'

import { Type, type Static } from '@fastify/type-provider-typebox'
import type { ArgusApp, ArgusModule } from 'argus'
import type { FastifyReply } from 'fastify'

import { checkYaml, runApply, runSecrets } from './apply.ts'
import type { ApplyFlags, Files } from './apply.ts'
import { runHvm } from './cli.ts'
import { contextsFile, readContexts } from './contexts.ts'
import type { HvmContext } from './contexts.ts'
import { diskMonitor } from './disks.ts'
import { runExec, startExec } from './exec.ts'
import type { ExecRequest, ExecResult } from './exec.ts'
import { HvmdError, call, failureOf, request as hvmdRequest } from './hvmd.ts'
import type { Transport } from './hvmd.ts'
import { inventory } from './inventory.ts'
import type { Inventory } from './inventory.ts'
import * as S from './schemas.ts'

export type { ExecResult, Files, HvmContext }

export const settings = Type.Object(
  {
    hvm: Type.String({
      minLength: 1,
      maxLength: 1000,
      default: 'hvm',
      description: 'The hvm command line, for apply, secrets and the contexts: a name on PATH or a path.',
      examples: ['/home/me/.local/bin/hvm'],
    }),
    ssh: Type.String({
      minLength: 1,
      maxLength: 1000,
      default: 'ssh',
      description: "The ssh that reaches a remote context's hvmd, as hvm does.",
      examples: ['/usr/bin/ssh'],
    }),
    sshOptions: Type.Array(Type.String({ maxLength: 1000 }), {
      maxItems: 50,
      default: [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
        '-o',
        'ControlMaster=auto',
        '-o',
        'ControlPath=/tmp/argus-hvm-%C',
        '-o',
        'ControlPersist=300',
      ],
      description:
        'Given to ssh before the host. The default never asks for a password, and keeps one ssh session per host for five minutes, so a request does not pay for a new one.',
      examples: [['-o', 'BatchMode=yes']],
    }),
    contextsFile: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1000,
        description:
          "hvm's contexts file; default $XDG_CONFIG_HOME/hvm/contexts.yaml, else ~/.config/hvm/contexts.yaml.",
        examples: ['/home/me/.config/hvm/contexts.yaml'],
      }),
    ),
  },
  { additionalProperties: false },
)

export type WorkspacesSettings = Static<typeof settings>

export interface ExecCommand {
  argv?: string[]
  line?: string // run as sh -c LINE
  user?: string
  dir?: string
  env?: Record<string, string>
  stdin?: string
  timeoutMs?: number
}

export interface WorkspacesApi {
  // hvm's contexts; `current` marks the one used when none is named.
  contexts(): HvmContext[]
  // A call to hvmd's own API (api/api.go in hvm), answered as JSON; path is the full path, starting /v1/, sent as
  // given. Rejects with an HvmdError.
  hvmd(method: string, path: string, opts?: { context?: string; body?: unknown }): Promise<unknown>
  list(context?: string): Promise<unknown>
  get(name: string, context?: string): Promise<unknown>
  // Runs a command in a running workspace to its end.
  exec(name: string, command: ExecCommand, context?: string): Promise<ExecResult>
  // hvm apply from the files' text; each line hvm prints goes to onLine. Resolves with hvm's exit code.
  apply(files: Files, opts?: ApplyFlags & { context?: string; onLine?: (line: string) => void }): Promise<number | null>
}

declare module 'argus' {
  interface ArgusModules {
    workspaces: WorkspacesApi
  }
}

/** @public (knip: what a module that needs workspaces catches from its calls: statusCode, code, message) */
export type { HvmdError }

const refusal = (err: HvmdError) => ({
  statusCode: err.statusCode,
  code: err.code,
  error: STATUS_CODES[err.statusCode] ?? 'Error',
  message: err.message,
})

// Answers an HvmdError in Fastify's shape; anything else goes to the server's error handler.
function refuse(reply: FastifyReply, err: unknown): FastifyReply {
  if (!(err instanceof HvmdError)) throw err
  return reply.code(err.statusCode).send(refusal(err))
}

// The answer of fn, or its HvmdError as a refusal.
const plain = async <T>(fn: () => Promise<T>, reply: FastifyReply) => {
  try {
    return await fn()
  } catch (err) {
    return refuse(reply, err)
  }
}

// A route's answer goes out as it came from hvmd, the schema documenting it; Fastify's own errors in its shape.
const asItCame = {
  serializerCompiler: () => (data: unknown) =>
    JSON.stringify(
      data instanceof Error
        ? {
            statusCode: 'statusCode' in data && typeof data.statusCode === 'number' ? data.statusCode : 500,
            ...('code' in data && typeof data.code === 'string' && { code: data.code }),
            error: STATUS_CODES['statusCode' in data && typeof data.statusCode === 'number' ? data.statusCode : 500],
            message: data.message,
          }
        : data,
    ),
}

const errors = { '4xx': S.Refusal, '5xx': S.Refusal }

// hvmd's path of a workspace, and of one of its actions.
const ws = (name: string, action = '') => `/v1/workspaces/${encodeURIComponent(name)}${action}`

const workspaces: ArgusModule<WorkspacesApi, WorkspacesSettings> = async (app, config) => {
  const transport: Transport = { ssh: config.ssh, sshOptions: config.sshOptions }
  const file = config.contextsFile ?? contextsFile()

  // hvm's contexts, read now; a file that cannot be read is a 502 with why.
  const readAll = (): HvmContext[] => {
    try {
      return readContexts(file)
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      throw new HvmdError(502, 'WORKSPACES_CONTEXTS_UNREADABLE', `cannot read hvm's contexts file ${file}: ${why}`)
    }
  }
  // The context a request names, else the current one; read from hvm's file every time.
  const contextOf = (name: string | undefined): HvmContext => {
    const all = readAll()
    const found = name === undefined ? all.find((c) => c.current) : all.find((c) => c.name === name)
    if (found === undefined) {
      const known = all.map((c) => c.name).join(', ')
      throw new HvmdError(404, 'WORKSPACES_UNKNOWN_CONTEXT', `no hvm context "${name ?? ''}" (there is ${known})`)
    }
    return found
  }
  const lists = inventory((context, signal) =>
    call(context, transport, { method: 'GET', path: '/v1/workspaces', signal }),
  )
  app.addHook('onClose', async () => {
    lists.close()
  })
  // What changes a workspace, run to its end: the lists kept from before are dropped.
  const change: Change = async (run) => {
    const done = lists.changing()
    try {
      return await run()
    } finally {
      done()
    }
  }
  const hvmd = (context: string | undefined, method: string, path: string, body?: unknown) => {
    const run = async () => call(contextOf(context), transport, { method, path, ...(body !== undefined && { body }) })
    return method === 'GET' ? run() : change(run)
  }

  // `hvm context ...`: the contexts file is hvm's own, so hvm changes it. Its refusal (`hvm: ...`) is a 400.
  const contextCommand = async (args: string[]): Promise<HvmContext[]> => {
    const result = await runHvm(config.hvm, ['context', ...args]).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err)
      throw new HvmdError(503, 'WORKSPACES_HVM_MISSING', `cannot run hvm (${config.hvm}): ${why}`)
    })
    if (result.code !== 0) {
      const message = result.stderr.trim().replace(/^hvm: /, '') || `hvm context exited with ${String(result.code)}`
      throw new HvmdError(400, 'WORKSPACES_BAD_REQUEST', message)
    }
    return readAll()
  }

  routes(app, { contextOf, hvmd, contextCommand, readAll, transport, config, lists, change })

  return {
    contexts: () => readAll(),
    // Async all through, so an unknown context or a bad command rejects rather than throws.
    hvmd: async (method, path, opts = {}) => hvmd(opts.context, method, path, opts.body),
    list: async (context) => hvmd(context, 'GET', '/v1/workspaces'),
    get: async (name, context) => hvmd(context, 'GET', ws(name)),
    exec: async (name, command, context) =>
      runExec(contextOf(context), transport, name, execRequest(command), {
        ...(command.stdin !== undefined && { stdin: Buffer.from(command.stdin) }),
        ...(command.timeoutMs !== undefined && { timeoutMs: command.timeoutMs }),
      }),
    apply: async (files, opts = {}) => {
      const { name } = contextOf(opts.context)
      const result = await change(() => runApply(config.hvm, name, files, opts, (line) => opts.onLine?.(line)))
      return result.code
    },
  }
}

// Whether a WebSocket's client has left, asked at any time after.
function leaving(socket: { once(event: 'close', listener: () => void): unknown }): () => boolean {
  let left = false
  socket.once('close', () => {
    left = true
  })
  return () => left
}

// The ExecRequest of a command: argv, or a shell line; env as NAME=value.
function execRequest(command: ExecCommand & { pty?: boolean; cols?: number; rows?: number }): ExecRequest {
  const argv = command.argv ?? (command.line === undefined ? undefined : ['sh', '-c', command.line])
  if (argv === undefined || (command.argv !== undefined && command.line !== undefined)) {
    throw new HvmdError(400, 'WORKSPACES_BAD_REQUEST', 'give the command as argv or as line, one of them')
  }
  return {
    argv,
    user: command.user ?? '',
    dir: command.dir ?? '',
    ...(command.env !== undefined && { env: Object.entries(command.env).map(([k, v]) => `${k}=${v}`) }),
    ...(command.pty === true && {
      pty: true,
      term: 'xterm-256color',
      cols: command.cols ?? 80,
      rows: command.rows ?? 24,
    }),
  }
}

// Runs it and answers as it goes: application/x-ndjson, each line it prints as {log, stream}, then {exit}.
const lines = async (
  reply: FastifyReply,
  run: (onLine: (line: string, stream: 'stdout' | 'stderr') => void) => Promise<{ code: number | null }>,
) => {
  const out = new PassThrough()
  const done = run((line, stream) => out.write(`${JSON.stringify({ log: line, stream })}\n`))
  done.then(
    ({ code }) => out.end(`${JSON.stringify({ exit: code })}\n`),
    (err: unknown) => {
      out.end(
        `${JSON.stringify({ log: `argus: ${err instanceof Error ? err.message : String(err)}`, stream: 'stderr' })}\n${JSON.stringify({ exit: null })}\n`,
      )
    },
  )
  return reply.header('content-type', 'application/x-ndjson').send(out)
}

type Change = <T>(run: () => Promise<T>) => Promise<T>

interface Deps {
  contextOf: (name: string | undefined) => HvmContext
  hvmd: (context: string | undefined, method: string, path: string, body?: unknown) => Promise<unknown>
  contextCommand: (args: string[]) => Promise<HvmContext[]>
  readAll: () => HvmContext[]
  transport: Transport
  config: WorkspacesSettings
  lists: Inventory
  change: Change
}

function routes(app: ArgusApp, d: Deps): void {
  const { hvmd } = d

  // --- contexts

  app.get(
    '/contexts',
    {
      ...asItCame,
      schema: {
        description:
          "hvm's contexts, the hosts it drives: default (hvmd on this machine) and every one added. current marks the one used without ?context=.",
        agent: 'read',
        response: { 200: S.Contexts, ...errors },
      },
    },
    async (_request, reply) => plain(async () => d.readAll(), reply),
  )

  app.post(
    '/contexts',
    {
      ...asItCame,
      schema: {
        description: 'Adds a context, as hvm context add does: a remote host reached over ssh. Answers every context.',
        body: S.AddContext,
        response: { 200: S.Contexts, ...errors },
      },
    },
    async (request, reply) => {
      const { name, url, socket, user } = request.body
      try {
        return await d.contextCommand([
          'add',
          name,
          url,
          ...(socket === undefined ? [] : ['--socket', socket]),
          ...(user === undefined ? [] : ['--user', user]),
        ])
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.put(
    '/contexts/current',
    {
      ...asItCame,
      schema: {
        description:
          'Switches the current context, as hvm context use does: requests without ?context= act on it from now on, and so does the hvm command line on this machine.',
        body: S.UseContext,
        response: { 200: S.Contexts, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return await d.contextCommand(['use', request.body.name])
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.delete(
    '/contexts/:name',
    {
      ...asItCame,
      schema: {
        description: 'Forgets a context, as hvm context rm does. Its workspaces keep running on that host.',
        params: S.ContextParams,
        response: { 200: S.Contexts, ...errors },
      },
    },
    async (request, reply) => {
      try {
        return await d.contextCommand(['rm', request.params.name])
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  // --- hvmd

  app.get(
    '/version',
    {
      ...asItCame,
      schema: {
        description: "The versions of the context's hvmd and the VM parts it runs.",
        agent: 'read',
        querystring: S.ContextQuery,
        response: { 200: S.Passed.Version, ...errors },
      },
    },
    async (request, reply) => plain(() => hvmd(request.query.context, 'GET', '/v1/version'), reply),
  )

  const monitor = diskMonitor(d.transport, d.lists)
  app.addHook('onClose', async () => {
    monitor.close()
  })
  app.get(
    '/disks',
    {
      schema: {
        description:
          'Guest filesystem usage for every workspace in a context. Samples running guests only, about once a minute while someone asks: measuredAt says when. Warns at 85% on any fresh disk.',
        querystring: S.ContextQuery,
        response: { 200: S.DiskReport, ...errors },
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store')
      return plain(() => monitor.report(d.contextOf(request.query.context)), reply)
    },
  )

  app.get(
    '/ws',
    {
      ...asItCame,
      schema: {
        description:
          "The context's workspaces, with their state, sizes and address (hvm ls). The list may be up to a minute old (the Age header says how many seconds), never older than a change made through this server; fresh=true asks the host now.",
        agent: 'read',
        querystring: S.ListQuery,
        response: { 200: S.Passed.Workspaces, ...errors },
      },
    },
    async (request, reply) =>
      plain(async () => {
        const { context, fresh } = request.query
        const { value, at } = await d.lists.read(d.contextOf(context), fresh === true ? 0 : undefined)
        reply.header('Age', Math.max(0, Math.floor((Date.now() - at) / 1000)))
        return value
      }, reply),
  )

  app.get(
    '/ws/:name',
    {
      ...asItCame,
      schema: {
        description:
          'One workspace in full (hvm inspect): state, last_error, address, hooks, pending hooks, env, workdir.',
        agent: 'read',
        params: S.WorkspaceParams,
        querystring: S.ContextQuery,
        response: { 200: S.Passed.Workspace, ...errors },
      },
    },
    async (request, reply) => plain(() => hvmd(request.query.context, 'GET', ws(request.params.name)), reply),
  )

  // A route whose answer is hvmd's own stream, passed on as it comes.
  const streamed = async (
    reply: FastifyReply,
    context: string | undefined,
    method: string,
    path: string,
    type: string,
  ) => {
    // A stream that changes a workspace (a start) has changed it when it ends.
    const done = method === 'GET' ? undefined : d.lists.changing()
    try {
      const answer = await hvmdRequest(d.contextOf(context), d.transport, { method, path })
      if (answer.kind === 'upgrade') {
        answer.socket.destroy()
        throw new HvmdError(502, 'WORKSPACES_HVMD_FAILED', 'hvmd switched protocols on a plain request')
      }
      if ((answer.response.statusCode ?? 500) >= 400) throw await failureOf(answer.response)
      if (done !== undefined) answer.response.once('close', done)
      return await reply.header('content-type', type).send(answer.response)
    } catch (err) {
      done?.()
      return refuse(reply, err)
    }
  }

  app.post(
    '/ws/:name/start',
    {
      ...asItCame,
      schema: {
        description:
          'Boots a workspace and runs its hooks (hvm start), answering as it goes: application/x-ndjson, each hook output line as {log}, then {workspace} running, or {error}. A suspended one resumes.',
        agent: 'write',
        params: S.WorkspaceParams,
        querystring: S.ContextQuery,
        response: { 200: S.Passed.Event, ...errors },
      },
    },
    async (request, reply) =>
      streamed(reply, request.query.context, 'POST', ws(request.params.name, '/start'), 'application/x-ndjson'),
  )

  app.post(
    '/ws/:name/stop',
    {
      ...asItCame,
      schema: {
        description: 'Shuts a workspace down (hvm stop), giving the guest ?grace= (default 10s); answers it stopped.',
        agent: 'write',
        params: S.WorkspaceParams,
        querystring: S.StopQuery,
        response: { 200: S.Passed.Workspace, ...errors },
      },
    },
    async (request, reply) => {
      const { grace } = request.query
      const query = grace === undefined ? '' : `?grace=${encodeURIComponent(grace)}`
      return plain(() => hvmd(request.query.context, 'POST', ws(request.params.name, `/stop${query}`)), reply)
    },
  )

  app.post(
    '/ws/:name/suspend',
    {
      ...asItCame,
      schema: {
        description: 'Snapshots a running workspace to disk and frees its memory (hvm suspend); start resumes it.',
        agent: 'write',
        params: S.WorkspaceParams,
        querystring: S.ContextQuery,
        response: { 200: S.Passed.Workspace, ...errors },
      },
    },
    async (request, reply) =>
      plain(() => hvmd(request.query.context, 'POST', ws(request.params.name, '/suspend')), reply),
  )

  app.post(
    '/ws/:name/restore',
    {
      ...asItCame,
      schema: {
        description: "Replaces a stopped workspace's disks, root and data, with a snapshot's (hvm restore).",
        agent: 'write',
        params: S.WorkspaceParams,
        querystring: S.ContextQuery,
        body: S.Restore,
        response: { 200: S.Passed.Workspace, ...errors },
      },
    },
    async (request, reply) =>
      plain(() => hvmd(request.query.context, 'POST', ws(request.params.name, '/restore'), request.body), reply),
  )

  app.delete(
    '/ws/:name',
    {
      ...asItCame,
      schema: {
        description: 'Removes a workspace and its disks (hvm rm); a running one only with force. Its snapshots stay.',
        params: S.WorkspaceParams,
        querystring: S.RemoveQuery,
        response: { 204: S.Removed, ...errors },
      },
    },
    async (request, reply) => {
      const query = request.query.force === true ? '?force=true' : ''
      try {
        await hvmd(request.query.context, 'DELETE', ws(request.params.name, query))
        return await reply.code(204).send(null)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.get(
    '/ws/:name/logs',
    {
      ...asItCame,
      schema: {
        description:
          "The workspace's console log (hvm logs), text/plain; with follow, the answer stays open and grows.",
        agent: 'read',
        params: S.WorkspaceParams,
        querystring: S.LogsQuery,
        response: { 200: S.Passed.Logs, ...errors },
      },
    },
    async (request, reply) => {
      const query = request.query.follow === true ? '?follow=true' : ''
      return streamed(
        reply,
        request.query.context,
        'GET',
        ws(request.params.name, `/logs${query}`),
        'text/plain; charset=utf-8',
      )
    },
  )

  app.post(
    '/ws/:name/exec',
    {
      ...asItCame,
      // stdin may be up to 8 MiB, which JSON makes longer.
      bodyLimit: 12 << 20,
      schema: {
        description:
          'Runs a command in a running workspace to its end (hvm exec), as argv or a shell line, with stdin, env, user and folder, and answers its exit code, stdout and stderr (each up to 8 MiB).',
        agent: 'write',
        params: S.WorkspaceParams,
        querystring: S.ContextQuery,
        body: S.Exec,
        response: { 200: S.ExecResult, ...errors },
      },
    },
    async (request, reply) => {
      try {
        const { stdin, timeoutMs } = request.body
        // A client gone before the command ended: the command is ended too.
        const gone = new AbortController()
        reply.raw.once('close', () => {
          if (!reply.raw.writableFinished) gone.abort()
        })
        return await runExec(
          d.contextOf(request.query.context),
          d.transport,
          request.params.name,
          execRequest(request.body),
          {
            ...(stdin !== undefined && { stdin: Buffer.from(stdin) }),
            ...(timeoutMs !== undefined && { timeoutMs }),
            signal: gone.signal,
          },
        )
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.get(
    '/ws/:name/exec/stream',
    {
      websocket: true,
      schema: {
        description:
          'A command in a running workspace as a WebSocket, for interactive use (hvm exec -t): with pty, a terminal for xterm.js. Binary messages from the server are its stdout (with pty, the terminal); binary messages to it are its stdin. Text messages are JSON: from the server {"started":true}, {"stderr":"<base64>"}, then {"exit":code} or {"error":"..."} as it ends; to it {"resize":[cols,rows]} and {"eof":true}.',
        params: S.WorkspaceParams,
        querystring: S.ExecStreamQuery,
      },
    },
    async (socket, request) => {
      const { context, ...command } = request.query
      const gone = leaving(socket)
      // What the client sends before the command starts is kept and delivered once it has.
      const early: { data: Buffer; isBinary: boolean }[] = []
      let deliver: ((data: Buffer, isBinary: boolean) => void) | null = null
      socket.on('message', (data, isBinary) => {
        const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
        if (deliver === null) early.push({ data: bytes, isBinary })
        else deliver(bytes, isBinary)
      })
      const close = (code: number, payload: unknown) => {
        if (socket.readyState === socket.OPEN) {
          socket.send(JSON.stringify(payload))
          socket.close(code)
        }
      }
      try {
        const session = await startExec(d.contextOf(context), d.transport, request.params.name, execRequest(command), {
          stdout: (bytes) => {
            socket.send(bytes, { binary: true })
          },
          stderr: (bytes) => {
            socket.send(JSON.stringify({ stderr: bytes.toString('base64') }))
          },
          end: ({ code, error }) => {
            close(1000, error === null ? { exit: code } : { error })
          },
        })
        if (gone()) {
          session.close()
          return
        }
        socket.send(JSON.stringify({ started: true }))
        socket.on('close', () => {
          session.close()
        })
        deliver = (bytes, isBinary) => {
          if (isBinary) {
            session.write(bytes)
            return
          }
          let message: unknown
          try {
            message = JSON.parse(bytes.toString('utf8'))
          } catch {
            socket.close(1003, 'unknown control message')
            return
          }
          if (typeof message !== 'object' || message === null) return
          if ('eof' in message && message.eof === true) session.eof()
          else if ('resize' in message && Array.isArray(message.resize)) {
            const size: unknown[] = message.resize
            const [cols, rows] = size
            if (typeof cols === 'number' && typeof rows === 'number') session.resize(rows, cols)
          } else socket.close(1003, 'unknown control message')
        }
        for (const { data, isBinary } of early.splice(0)) deliver(data, isBinary)
      } catch (err) {
        if (gone()) return
        const answer =
          err instanceof HvmdError
            ? refusal(err)
            : {
                statusCode: 500,
                code: 'WORKSPACES_INTERNAL',
                error: 'Internal Server Error',
                message: 'internal error',
              }
        close(answer.statusCode === 503 ? 1013 : 1008, { error: answer })
      }
    },
  )

  // --- snapshots

  app.get(
    '/snapshots',
    {
      ...asItCame,
      schema: {
        description: "The context's snapshots (hvm snapshot ls): label, source workspace, size, state.",
        agent: 'read',
        querystring: S.ContextQuery,
        response: { 200: S.Passed.Snapshots, ...errors },
      },
    },
    async (request, reply) => plain(() => hvmd(request.query.context, 'GET', '/v1/snapshots'), reply),
  )

  app.post(
    '/snapshots',
    {
      ...asItCame,
      schema: {
        description:
          "Copies a workspace's disks to a labelled snapshot (hvm snapshot take); a running one pauses for the copy.",
        agent: 'write',
        querystring: S.ContextQuery,
        body: S.TakeSnapshot,
        response: { 200: S.Passed.Snapshot, ...errors },
      },
    },
    async (request, reply) => plain(() => hvmd(request.query.context, 'POST', '/v1/snapshots', request.body), reply),
  )

  app.delete(
    '/snapshots/:label',
    {
      ...asItCame,
      schema: {
        description: 'Deletes a snapshot (hvm snapshot rm).',
        params: S.SnapshotParams,
        querystring: S.ContextQuery,
        response: { 204: S.Removed, ...errors },
      },
    },
    async (request, reply) => {
      try {
        await hvmd(request.query.context, 'DELETE', `/v1/snapshots/${encodeURIComponent(request.params.label)}`)
        return await reply.code(204).send(null)
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/snapshots/:label/clone',
    {
      ...asItCame,
      schema: {
        description: 'Makes a new, stopped workspace from a snapshot, with its spec and secrets (hvm clone).',
        agent: 'write',
        params: S.SnapshotParams,
        querystring: S.ContextQuery,
        body: S.Clone,
        response: { 200: S.Passed.Workspace, ...errors },
      },
    },
    async (request, reply) =>
      plain(
        () =>
          hvmd(
            request.query.context,
            'POST',
            `/v1/snapshots/${encodeURIComponent(request.params.label)}/clone`,
            request.body,
          ),
        reply,
      ),
  )

  // --- the hvm command line

  app.post(
    '/apply',
    {
      ...asItCame,
      bodyLimit: 4 << 20,
      schema: {
        description:
          "Creates or updates a workspace from hvm.yaml and Dockerfile.hvm sent as text, as hvm apply does: plans, then builds, rebuilds, resizes, stores secrets and starts as needed, answering as it goes (application/x-ndjson: hvm's lines as {log, stream}, then {exit}, 0 when it all went). The two files are the whole build context; hvm.secrets.yaml, when sent, says where the secrets come from on the Argus server's machine.",
        agent: 'write',
        querystring: S.ContextQuery,
        body: S.Apply,
        response: { 200: S.CliLine, ...errors },
      },
    },
    async (request, reply) => {
      const { yaml, dockerfile, secrets, ...flags } = request.body
      try {
        const context = d.contextOf(request.query.context).name
        const files: Files = { yaml, dockerfile, ...(secrets !== undefined && { secrets }) }
        // The files are checked before the answer starts, so a bad one is a 400, not a line.
        checkYaml(yaml)
        return await lines(reply, (onLine) => d.change(() => runApply(d.config.hvm, context, files, flags, onLine)))
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )

  app.post(
    '/secrets',
    {
      ...asItCame,
      bodyLimit: 4 << 20,
      schema: {
        description:
          "Resolves the secrets hvm.yaml declares, on the Argus server's machine, and stores them in the workspace, as hvm secrets does: a running one gets them at once and runs on_secrets. With check, only says whether each resolves. Answers as it goes, like apply.",
        querystring: S.ContextQuery,
        body: S.Secrets,
        response: { 200: S.CliLine, ...errors },
      },
    },
    async (request, reply) => {
      const { yaml, secrets, check } = request.body
      try {
        const context = d.contextOf(request.query.context).name
        checkYaml(yaml)
        return await lines(reply, (onLine) =>
          d.change(() =>
            runSecrets(
              d.config.hvm,
              context,
              { yaml, ...(secrets !== undefined && { secrets }) },
              check === true,
              onLine,
            ),
          ),
        )
      } catch (err) {
        return refuse(reply, err)
      }
    },
  )
}

export default workspaces
