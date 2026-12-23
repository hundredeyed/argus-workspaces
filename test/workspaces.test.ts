// The workspaces module against a fake hvm (test/fake-hvm.ts): hvmd reached through a fake ssh, as hvm reaches it,
// and through its local socket; the hvm command line for apply, secrets and the contexts.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import type { FastifyInstance } from 'fastify'

import { buildServer } from '../../../src/server.ts'
import { auth, makeModules, onlyModules, status, testConfig, TOKEN, within } from '../../../test/helpers.ts'
import { FAKE_HVM, FAKE_SSH, fakeHvmd } from './fake-hvm.ts'
import type { FakeHvmd } from './fake-hvm.ts'

const MODULES = path.join(import.meta.dirname, '..', '..')
const TMP = path.join(import.meta.dirname, '.tmp')
const WAIT_MS = 5000

const apps = new Set<FastifyInstance>()
const fakes = new Set<FakeHvmd>()
afterEach(async () => {
  for (const app of apps) await app.close()
  apps.clear()
  for (const fake of fakes) await fake.close()
  fakes.clear()
})

interface HvmRun {
  argv: string[]
  dir?: string
  files?: Record<string, { mode: string; text: string }>
}

// The JSON lines of a log a fake wrote, none when it wrote none.
const readLines = (file: string): unknown[] =>
  fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as unknown)
    : []

// Polls until check() is true, for at most WAIT_MS.
const until = async (check: () => boolean, what: string) =>
  within(
    (async () => {
      while (!check()) await new Promise((resolve) => setTimeout(resolve, 20))
    })(),
    WAIT_MS,
    what,
  )

interface Rig {
  app: FastifyInstance
  fake: FakeHvmd
  dir: string
  contexts: string // hvm's contexts file
  ssh: () => string[][] // every ssh run, its arguments
  hvm: () => HvmRun[]
}

// A fake hvmd, reached as context `box` (ssh://root@box:2222, current) and as `default` (its socket here).
async function rig(modulesDir = MODULES): Promise<Rig> {
  fs.mkdirSync(TMP, { recursive: true })
  const dir = fs.mkdtempSync(path.join(TMP, 'hvm-'))
  const fake = await fakeHvmd(path.join(dir, 'hvmd.sock'))
  fakes.add(fake)
  // .cjs: inside the repository, an extensionless script would be read as an ES module (package.json's type).
  const ssh = path.join(dir, 'ssh.cjs')
  const hvm = path.join(dir, 'hvm.cjs')
  fs.writeFileSync(ssh, FAKE_SSH, { mode: 0o755 })
  fs.writeFileSync(hvm, FAKE_HVM, { mode: 0o755 })
  const contexts = path.join(dir, 'contexts.yaml')
  fs.writeFileSync(
    contexts,
    `current: box\ncontexts:\n    box:\n        ssh: ssh://root@box:2222\n        socket: ${fake.socket}\n`,
  )
  const sshLog = path.join(dir, 'ssh.log')
  const hvmLog = path.join(dir, 'hvm.log')
  process.env.FAKE_SSH_LOG = sshLog
  process.env.FAKE_HVM_LOG = hvmLog
  process.env.FAKE_HVM_CONTEXTS = contexts
  process.env.HVM_SOCKET = fake.socket
  delete process.env.FAKE_SSH_FAIL
  delete process.env.HVM_CONTEXT
  const app = await buildServer({
    config: testConfig({
      modulesDir,
      modules: onlyModules(MODULES, { workspaces: { ssh, hvm, contextsFile: contexts } }),
    }),
    token: TOKEN,
  })
  apps.add(app)
  return {
    app,
    fake,
    dir,
    contexts,
    ssh: () => readLines(sshLog) as string[][],
    hvm: () => readLines(hvmLog) as HvmRun[],
  }
}

const get = (app: FastifyInstance, url: string) => app.inject({ url, headers: auth })
const send = (app: FastifyInstance, method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth, ...(payload !== undefined && { payload: payload as object }) })

test("the contexts are hvm's: default and every stored one, the current marked; an unknown one is refused", async () => {
  const { app, fake } = await rig()
  assert.deepEqual({ ...(await status(app)) }.workspaces, ['running', undefined])
  const contexts = await get(app, '/api/workspaces/contexts')
  assert.deepEqual(contexts.json(), [
    { name: 'default', ssh: null, socket: fake.socket, user: null, current: false },
    { name: 'box', ssh: 'ssh://root@box:2222', socket: fake.socket, user: null, current: true },
  ])
  const unknown = await get(app, '/api/workspaces/ws?context=nope')
  assert.equal(unknown.statusCode, 404)
  assert.deepEqual(unknown.json(), {
    statusCode: 404,
    code: 'WORKSPACES_UNKNOWN_CONTEXT',
    error: 'Not Found',
    message: 'no hvm context "nope" (there is default, box)',
  })
})

test('a remote context is reached as hvm reaches it: ssh -T ... -- HOST hvm dial-stdio --socket, the socket quoted', async () => {
  const { app, fake, ssh } = await rig()
  const list = await get(app, '/api/workspaces/ws')
  assert.equal(list.statusCode, 200, list.body)
  assert.equal(list.json()[0].name, 'demo')
  const [args] = ssh()
  assert.ok(args !== undefined)
  assert.equal(args[0], '-T')
  assert.ok(args.includes('BatchMode=yes') && args.includes('ControlMaster=auto'), String(args))
  assert.deepEqual(args.slice(-10), [
    '-p',
    '2222',
    '-l',
    'root',
    '--',
    'box',
    'hvm',
    'dial-stdio',
    '--socket',
    `'${fake.socket}'`,
  ])
  // The local context goes to the socket, without ssh.
  const local = await get(app, '/api/workspaces/version?context=default')
  assert.deepEqual(local.json(), { hvmd: 'v0.7.0', firecracker: 'v1.13.1', kernel: '6.1.141' })
  assert.equal(ssh().length, 1)
})

test("a workspace's life: inspect, a streamed start, stop with grace, suspend, restore, logs, and rm", async () => {
  const { app, fake } = await rig()
  assert.equal((await get(app, '/api/workspaces/ws/demo')).json().state, 'running')
  const missing = await get(app, '/api/workspaces/ws/nope')
  assert.equal(missing.statusCode, 404)
  assert.deepEqual(missing.json(), {
    statusCode: 404,
    code: 'WORKSPACES_NOT_FOUND',
    error: 'Not Found',
    message: 'no such workspace: nope',
  })

  const busy = await send(app, 'DELETE', '/api/workspaces/ws/demo')
  assert.equal(busy.statusCode, 409)
  assert.equal(busy.json().code, 'WORKSPACES_CONFLICT')
  assert.equal(busy.json().message, 'wrong workspace state: workspace is running')

  const stopped = await send(app, 'POST', '/api/workspaces/ws/demo/stop?grace=30s')
  assert.equal(stopped.json().state, 'stopped')
  assert.equal(fake.requests.at(-1)?.url, '/v1/workspaces/demo/stop?grace=30s')

  const started = await send(app, 'POST', '/api/workspaces/ws/demo/start')
  assert.equal(started.statusCode, 200)
  assert.match(String(started.headers['content-type']), /^application\/x-ndjson/)
  const events = started.body
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>)
  const [first, last] = events
  assert.deepEqual(first, { log: 'hvm: on_start 1/1: true' })
  assert.equal((last?.workspace as { state: string } | undefined)?.state, 'running')

  assert.equal((await send(app, 'POST', '/api/workspaces/ws/demo/suspend')).json().state, 'suspended')
  const restored = await send(app, 'POST', '/api/workspaces/ws/demo/restore', { label: 'before' })
  assert.equal(restored.statusCode, 200)
  assert.deepEqual(fake.requests.at(-1)?.body, { label: 'before' })
  const logs = await get(app, '/api/workspaces/ws/demo/logs?follow=true')
  assert.equal(logs.body, '[  OK  ] Started hvm-agent.service.\n')
  assert.equal(fake.requests.at(-1)?.url, '/v1/workspaces/demo/logs?follow=true')

  const removed = await send(app, 'DELETE', '/api/workspaces/ws/demo?force=true')
  assert.equal(removed.statusCode, 204)
})

test('snapshots: list, take, clone and delete', async () => {
  const { app, fake } = await rig()
  assert.equal((await get(app, '/api/workspaces/snapshots')).json()[0].label, 'before')
  const taken = await send(app, 'POST', '/api/workspaces/snapshots', { workspace: 'demo', label: 'before' })
  assert.equal(taken.json().source, 'demo')
  assert.deepEqual(fake.requests.at(-1)?.body, { workspace: 'demo', label: 'before' })
  const clone = await send(app, 'POST', '/api/workspaces/snapshots/before/clone', { name: 'copy' })
  assert.equal(clone.json().name, 'copy')
  assert.equal((await send(app, 'DELETE', '/api/workspaces/snapshots/before')).statusCode, 204)
})

test('exec runs a command to its end: its code, stdout and stderr; stdin; a shell line; a time limit', async () => {
  const { app, fake } = await rig()
  const echo = await send(app, 'POST', '/api/workspaces/ws/demo/exec', {
    argv: ['echo', 'hi', 'there'],
    user: 'dev',
    env: { A: '1' },
  })
  assert.deepEqual(echo.json(), { code: 0, stdout: 'hi there\n', stderr: '', timedOut: false, truncated: false })
  assert.deepEqual(fake.execs.at(-1), { argv: ['echo', 'hi', 'there'], user: 'dev', dir: '', env: ['A=1'] })

  const cat = await send(app, 'POST', '/api/workspaces/ws/demo/exec', { argv: ['cat'], stdin: 'piped in' })
  assert.equal(cat.json().stdout, 'piped in')

  const fail = await send(app, 'POST', '/api/workspaces/ws/demo/exec', { line: 'fail' })
  assert.deepEqual(fail.json(), { code: 3, stdout: '', stderr: 'boom\n', timedOut: false, truncated: false })
  assert.deepEqual(fake.execs.at(-1)?.argv, ['sh', '-c', 'fail'])

  const broken = await send(app, 'POST', '/api/workspaces/ws/demo/exec', { argv: ['broken'] })
  assert.equal(broken.json().code, null)
  assert.match(broken.json().error, /executable file not found/)

  const slow = await send(app, 'POST', '/api/workspaces/ws/demo/exec', { argv: ['sleep'], timeoutMs: 200 })
  assert.deepEqual(slow.json(), { code: null, stdout: '', stderr: '', timedOut: true, truncated: false })

  const both = await send(app, 'POST', '/api/workspaces/ws/demo/exec', { argv: ['ls'], line: 'ls' })
  assert.equal(both.statusCode, 400)
  assert.equal(both.json().message, 'give the command as argv or as line, one of them')
  const nowhere = await send(app, 'POST', '/api/workspaces/ws/nope/exec', { argv: ['ls'] })
  assert.equal(nowhere.statusCode, 404)
})

test('the exec WebSocket gives a terminal: stdin and stdout as bytes, a resize, eof, then the exit code', async () => {
  const { app, fake } = await rig()
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const url = `${address.replace('http', 'ws')}/api/workspaces/ws/demo/exec/stream?argv=cat&pty=true&cols=100&rows=30`
  const ws = new WebSocket(url, ['argus', `argus-token.${TOKEN}`])
  ws.binaryType = 'arraybuffer'
  const messages: (string | Buffer)[] = []
  ws.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data
    messages.push(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer))
  })
  await until(() => messages.includes('{"started":true}'), 'started')
  assert.deepEqual(fake.execs.at(-1), {
    argv: ['cat'],
    user: '',
    dir: '',
    pty: true,
    term: 'xterm-256color',
    cols: 100,
    rows: 30,
  })
  ws.send(new TextEncoder().encode('hello'))
  await until(() => messages.some((m) => Buffer.isBuffer(m) && m.toString() === 'hello'), 'the echo')
  ws.send(JSON.stringify({ resize: [120, 40] }))
  await until(() => fake.resizes.length === 1, 'the resize')
  assert.deepEqual(fake.resizes[0], { rows: 40, cols: 120 })
  ws.send(JSON.stringify({ eof: true }))
  await until(() => messages.includes('{"exit":0}'), 'the exit')
})

test('apply writes hvm.yaml and the Dockerfile to a private folder, runs hvm apply there, streams its lines, and removes it', async () => {
  const { app, hvm } = await rig()
  const yaml = 'name: demo\nresources:\n  memory_mib: 4096\n'
  const dockerfile = 'FROM ubuntu:24.04\n'
  const answer = await send(app, 'POST', '/api/workspaces/apply?context=box', {
    yaml,
    dockerfile,
    secrets: 'PYPI_TOKEN:\n  env: PYPI_TOKEN\n',
    dryRun: true,
  })
  assert.equal(answer.statusCode, 200, answer.body)
  assert.match(String(answer.headers['content-type']), /^application\/x-ndjson/)
  const lines = answer.body
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.deepEqual(lines.at(0), { log: 'plan for demo:', stream: 'stdout' })
  assert.ok(lines.some((l) => l.stream === 'stderr' && l.log === 'hvm: a line on stderr'))
  assert.deepEqual(lines.at(-1), { exit: 0 })
  const [run] = hvm()
  assert.ok(run !== undefined)
  assert.deepEqual(run.argv, ['--context', 'box', 'apply', '-f', 'hvm.yaml', '--dry-run'])
  assert.deepEqual(run.files, {
    'Dockerfile.hvm': { mode: '644', text: dockerfile },
    'hvm.secrets.yaml': { mode: '600', text: 'PYPI_TOKEN:\n  env: PYPI_TOKEN\n' },
    'hvm.yaml': { mode: '644', text: yaml },
  })
  assert.equal(fs.existsSync(run.dir ?? ''), false)

  const failed = await send(app, 'POST', '/api/workspaces/apply', { yaml: 'name: fails\n', dockerfile })
  assert.deepEqual(
    failed.body
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as unknown)
      .at(-1),
    { exit: 1 },
  )
})

test('apply refuses a hvm.yaml that names its own build context or Dockerfile, or is not one', async () => {
  const { app, hvm } = await rig()
  const dockerfile = 'FROM ubuntu:24.04\n'
  for (const [yaml, message] of [
    [
      'name: demo\nbuild:\n  context: /\n',
      'build.context in hvm.yaml must be left out: the build context is the files sent',
    ],
    [
      'name: demo\nbuild:\n  dockerfile: ../x\n',
      'build.dockerfile in hvm.yaml must be left out: the Dockerfile is the one sent',
    ],
    ['- a list\n', 'hvm.yaml must be a mapping'],
    ['resources: {}\n', 'hvm.yaml has no name'],
  ] as const) {
    const answer = await send(app, 'POST', '/api/workspaces/apply', { yaml, dockerfile })
    assert.equal(answer.statusCode, 400, yaml)
    assert.deepEqual(answer.json(), { statusCode: 400, code: 'WORKSPACES_BAD_REQUEST', error: 'Bad Request', message })
  }
  assert.deepEqual(hvm(), [])
})

test('secrets runs hvm secrets on hvm.yaml and hvm.secrets.yaml, or only checks them', async () => {
  const { app, hvm } = await rig()
  const answer = await send(app, 'POST', '/api/workspaces/secrets', {
    yaml: 'name: demo\nsecrets:\n  - name: PYPI_TOKEN\n',
    check: true,
  })
  assert.equal(answer.statusCode, 200)
  const [run] = hvm()
  assert.ok(run !== undefined)
  assert.deepEqual(run.argv, ['--context', 'box', 'secrets', '-f', 'hvm.yaml', '--check'])
  assert.deepEqual(Object.keys(run.files ?? {}), ['hvm.yaml'])
})

test('the current context switches as hvm context use does; contexts are added and removed as hvm does it', async () => {
  const { app, fake, ssh, hvm } = await rig()
  const switched = await send(app, 'PUT', '/api/workspaces/contexts/current', { name: 'default' })
  assert.equal(switched.statusCode, 200, switched.body)
  assert.deepEqual(
    switched
      .json()
      .filter((c: { current: boolean }) => c.current)
      .map((c: { name: string }) => c.name),
    ['default'],
  )
  assert.deepEqual(hvm().at(-1)?.argv, ['context', 'use', 'default'])
  // Without ?context=, requests now go to the local socket: no ssh.
  assert.equal((await get(app, '/api/workspaces/ws')).statusCode, 200)
  assert.equal(ssh().length, 0)

  const unknown = await send(app, 'PUT', '/api/workspaces/contexts/current', { name: 'nope' })
  assert.equal(unknown.statusCode, 400)
  assert.equal(unknown.json().message, 'unknown context "nope"')

  const added = await send(app, 'POST', '/api/workspaces/contexts', { name: 'vmbox', url: 'ssh://root@vm.example.com' })
  assert.deepEqual(
    added.json().map((c: { name: string }) => c.name),
    ['default', 'box', 'vmbox'],
  )
  assert.deepEqual(hvm().at(-1)?.argv, ['context', 'add', 'vmbox', 'ssh://root@vm.example.com'])
  const removed = await send(app, 'DELETE', '/api/workspaces/contexts/vmbox')
  assert.deepEqual(
    removed.json().map((c: { name: string }) => c.name),
    ['default', 'box'],
  )
  assert.equal(fake.requests.length, 1)
})

test('a host that cannot be reached answers 503 with why: ssh refused, or no local socket', async () => {
  const { app } = await rig()
  process.env.FAKE_SSH_FAIL = '1'
  const remote = await get(app, '/api/workspaces/ws')
  assert.equal(remote.statusCode, 503)
  assert.deepEqual(remote.json(), {
    statusCode: 503,
    code: 'WORKSPACES_UNAVAILABLE',
    error: 'Service Unavailable',
    message: 'cannot reach hvmd of context box: ssh: connect to host box port 22: Connection refused',
  })
  process.env.HVM_SOCKET = path.join(TMP, 'no-hvmd.sock')
  const local = await get(app, '/api/workspaces/ws?context=default')
  assert.equal(local.statusCode, 503)
  assert.match(local.json().message, /^hvmd of context default: connect ENOENT /)
})

test('another module uses the API: the contexts, a list, an exec and an apply', async () => {
  const modulesDir = await makeModules({
    caller: {
      needs: { modules: { workspaces: '*' } },
      code: `export default async (app) => {
        const { workspaces } = app.modules
        app.get('/try', { schema: { description: 'uses the workspaces API' } }, async () => {
          const lines = []
          const code = await workspaces.apply({ yaml: 'name: demo\\n', dockerfile: 'FROM ubuntu:24.04\\n' }, { onLine: (l) => lines.push(l) })
          let missing
          try { await workspaces.get('nope') } catch (err) { missing = err.code }
          return {
            contexts: workspaces.contexts().map((c) => c.name),
            listed: (await workspaces.list()).map((w) => w.name),
            exec: await workspaces.exec('demo', { argv: ['echo', 'ok'] }),
            // hvm's stdout and stderr come on two pipes, so which of their lines comes last is not fixed.
            applied: { code, printed: lines.includes('applied demo') },
            missing,
          }
        })
      }`,
    },
  })
  fs.cpSync(path.join(MODULES, 'workspaces'), path.join(modulesDir, 'workspaces'), { recursive: true })
  const { app } = await rig(modulesDir)
  const answer = await get(app, '/api/caller/try')
  assert.equal(answer.statusCode, 200, answer.body)
  assert.deepEqual(answer.json(), {
    contexts: ['default', 'box'],
    listed: ['demo'],
    exec: { code: 0, stdout: 'ok\n', stderr: '', timedOut: false, truncated: false },
    applied: { code: 0, printed: true },
    missing: 'WORKSPACES_NOT_FOUND',
  })
})

test('a missing hvm, or a contexts file that is not YAML, is said in a clear error, not a 500', async () => {
  const { app, contexts } = await rig()
  fs.writeFileSync(contexts, 'contexts: [\n')
  const unreadable = await get(app, '/api/workspaces/contexts')
  assert.equal(unreadable.statusCode, 502)
  assert.equal(unreadable.json().code, 'WORKSPACES_CONTEXTS_UNREADABLE')
  assert.match(unreadable.json().message, /^cannot read hvm's contexts file /)
  assert.equal((await get(app, '/api/workspaces/ws')).json().code, 'WORKSPACES_CONTEXTS_UNREADABLE')

  const noHvm = await buildServer({
    config: testConfig({
      modulesDir: MODULES,
      modules: {
        hello: { enabled: false, settings: {} },
        notes: { enabled: false, settings: {} },
        terminals: { enabled: false, settings: {} },
        workspaces: { enabled: true, settings: { hvm: path.join(TMP, 'no-such-hvm'), contextsFile: contexts } },
      },
    }),
    token: TOKEN,
  })
  apps.add(noHvm)
  const missing = await send(noHvm, 'PUT', '/api/workspaces/contexts/current', { name: 'default' })
  assert.equal(missing.statusCode, 503)
  assert.equal(missing.json().code, 'WORKSPACES_HVM_MISSING')
})

test('the exec WebSocket keeps what a client sends before the command started', async () => {
  const { app } = await rig()
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const ws = new WebSocket(`${address.replace('http', 'ws')}/api/workspaces/ws/demo/exec/stream?argv=cat`, [
    'argus',
    `argus-token.${TOKEN}`,
  ])
  ws.binaryType = 'arraybuffer'
  const messages: (string | Buffer)[] = []
  ws.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data
    messages.push(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer))
  })
  await within(
    new Promise((resolve) => {
      ws.addEventListener('open', resolve)
    }),
    WAIT_MS,
    'open',
  )
  // At once, without waiting for {"started":true}.
  ws.send(new TextEncoder().encode('early'))
  ws.send(JSON.stringify({ eof: true }))
  await until(() => messages.includes('{"exit":0}'), 'the exit')
  assert.ok(messages.some((m) => Buffer.isBuffer(m) && m.toString() === 'early'))
})

test('a client that leaves a running exec ends the command', async () => {
  const { app, fake } = await rig()
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const abort = new AbortController()
  const asked = fetch(`${address}/api/workspaces/ws/demo/exec`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ argv: ['sleep'] }),
    signal: abort.signal,
  }).catch(() => 'aborted')
  await until(() => fake.execs.length === 1, 'the exec reached hvmd')
  const before = fake.closedExecs
  abort.abort()
  assert.equal(await asked, 'aborted')
  await until(() => fake.closedExecs === before + 1, 'the exec connection was closed')
})

test('the API rejects, never throws: an unknown context, a bad command', async () => {
  const modulesDir = await makeModules({
    caller: {
      needs: { modules: { workspaces: '*' } },
      code: `export default async (app) => {
        const { workspaces } = app.modules
        app.get('/try', { schema: { description: 'uses the workspaces API wrongly' } }, async () => {
          const caught = []
          for (const call of [() => workspaces.list('nope'), () => workspaces.exec('demo', {})]) {
            await call().catch((err) => caught.push(err.code))
          }
          return caught
        })
      }`,
    },
  })
  fs.cpSync(path.join(MODULES, 'workspaces'), path.join(modulesDir, 'workspaces'), { recursive: true })
  const { app } = await rig(modulesDir)
  assert.deepEqual((await get(app, '/api/caller/try')).json(), ['WORKSPACES_UNKNOWN_CONTEXT', 'WORKSPACES_BAD_REQUEST'])
})

test('guest disk reports use socket and SSH separately, preserve /ws and never start stopped guests', async () => {
  const { app, fake } = await rig()
  const route = '/api/workspaces/disks'
  assert.equal((await app.inject({ url: route })).statusCode, 401)
  assert.equal((await get(app, route + '?context=absent')).statusCode, 404)
  const old = await get(app, '/api/workspaces/ws')
  assert.equal(old.statusCode, 200)
  assert.equal(fake.execs.length, 0)
  const r = await get(app, route)
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.headers['cache-control'], 'no-store')
  const report = r.json<{
    context: string
    warningPercent: number
    workspaces: { warning: boolean; disks: { mount: string; usePercent: number }[] }[]
  }>()
  assert.equal(report.context, 'box')
  assert.equal(report.warningPercent, 85)
  assert.equal(report.workspaces[0]?.warning, true)
  assert.deepEqual(
    report.workspaces[0].disks.map((d) => [d.mount, d.usePercent]),
    [
      ['/', 43],
      ['/home', 85],
    ],
  )
  assert.deepEqual(fake.execs, [{ argv: ['/bin/df', '-kP', '/', '/home'], dir: '/', user: '', env: ['LC_ALL=C'] }])
  assert.equal((await get(app, route + '?context=box')).statusCode, 200)
  assert.equal(fake.execs.length, 1)
  assert.equal((await get(app, route + '?context=default')).statusCode, 200)
  assert.equal(fake.execs.length, 2)
  assert.equal((await get(app, '/api/workspaces/ws')).body, old.body)
  await send(app, 'POST', '/api/workspaces/ws/demo/stop')
  const stopped = await get(app, route)
  assert.equal(stopped.json().workspaces[0].warning, null)
  assert.equal(stopped.json().workspaces[0].disks[0].status, 'stale')
  assert.equal(stopped.json().workspaces[0].disks[0].reason, 'not_running')
  assert.equal(fake.execs.length, 2)
  assert.ok(!fake.requests.some((req) => req.url.includes('/start')))
})

test('the list of workspaces is asked of the host once for every asker, and again after a change made here', async () => {
  const { app, fake } = await rig()
  const asked = () => fake.requests.filter((r) => r.method === 'GET' && r.url === '/v1/workspaces').length
  const state = async (query = '') => {
    const r = await get(app, `/api/workspaces/ws${query}`)
    assert.equal(r.statusCode, 200, r.body)
    assert.match(String(r.headers.age), /^\d+$/)
    return r.json()[0].state as string
  }
  assert.deepEqual(await Promise.all([state(), state(), state('?context=box')]), ['running', 'running', 'running'])
  assert.equal((await get(app, '/api/workspaces/disks')).statusCode, 200)
  assert.equal(asked(), 1, 'the disks report uses the same list')
  await state('?fresh=true')
  assert.equal(asked(), 2)
  await state('?context=default')
  assert.equal(asked(), 3, 'another context is another list')

  await send(app, 'POST', '/api/workspaces/ws/demo/stop')
  assert.equal(await state(), 'stopped')
  assert.equal(await state(), 'stopped')
  assert.equal(asked(), 4)
  assert.equal((await send(app, 'POST', '/api/workspaces/ws/demo/start')).statusCode, 200)
  assert.equal(await state(), 'running', 'a start answers as a stream: the change ends with it')
  assert.equal(await state(), 'running')
  assert.equal(asked(), 5)
})

test('a guest that never upgrades the disk probe times out and releases its socket', { timeout: 10000 }, async () => {
  const { app, fake } = await rig()
  fake.stallProbe = true
  const url = '/api/workspaces/disks?context=default'
  const response = await get(app, url)
  assert.equal(response.statusCode, 200, response.body)
  const vm = response.json().workspaces[0]
  assert.equal(vm.warning, null)
  assert.equal(vm.disks[0].reason, 'timeout')
  assert.equal(vm.disks[1].status, 'unavailable')
  await until(() => fake.closedExecs === 1, 'closed probe')
  assert.equal((await get(app, url)).statusCode, 200)
  assert.equal(fake.execs.length, 1)
})
