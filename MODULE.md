## Purpose

`workspaces` drives hvm workspaces over HTTP: Firecracker microVMs built from a Dockerfile, on any host hvm knows.
Through it a caller lists hvm's hosts (its contexts) and picks the current one, creates or updates a workspace from
`hvm.yaml` and `Dockerfile.hvm` sent as text, starts, stops, suspends, removes and snapshots workspaces, reads their
console log, and runs commands in them: to their end with one request, or interactively over a WebSocket with a
terminal. Other modules get the same through `app.modules.workspaces`.

## Problem

An agent or a program that wants a disposable Linux machine for builds, tests or services has the `hvm` command line,
which needs a shell on a machine that has hvm and its contexts set up. A browser, a remote agent or another Argus module
has none. Without this module each would shell out to `hvm`, parse its text output, and keep its own ssh connections to
each host. The module answers hvmd's own JSON as hvmd gives it, streams what is slow (a start, an apply, a log), and
reaches each host as hvm itself does, so the Argus server's machine needs only the `hvm` command line and ssh access to
the hosts.

## Concepts

- **Context**: a host hvm drives, read from hvm's own contexts file. `default` is hvmd on the Argus server's machine,
  through its socket (`/run/hvm/hvmd.sock`, or `$HVM_SOCKET`); every other context is a remote hvmd reached over ssh
  (`ssh://[user@]host[:port]`). `current` marks the context a request without `?context=` acts on: the server's
  `$HVM_CONTEXT` when set, else the file's `current`, else `default`. Every route that touches a workspace takes
  `?context=<name>`. The file is read on each request, so a change made with `hvm context ...` on the server's machine
  counts at once.
- **Workspace**: one microVM on one host, named by a DNS label of at most 31 characters (`demo`), unique per owner on
  that host. The owner is the user hvmd sees: the user the Argus server runs as for `default`, the ssh user for a remote
  context. hvmd reports it with `state`, `last_error` (why the last start or step failed), `address`, `default_user`
  (who runs commands when none is named), its sizes (`vcpus`, `memory_mib`, `disk_gib`, `data_gib`), `hooks`,
  `create_pending` and `data_create_pending`, `env` and `workdir`; the module passes every field on.
- **States**: `stopped`, `starting`, `running`, `stopping`, `suspending`, `suspended`, `snapshotting`. `start` takes a
  stopped or suspended workspace to `running` (a suspended one resumes, its processes kept); `stop` takes it to
  `stopped` (a suspended one loses its saved memory); `suspend` saves a running one's memory to disk and frees it.
  A command (exec) needs `running`; `restore` needs `stopped`. An action in the wrong state is refused with 409
  `wrong workspace state: workspace is <state>`.
- **Hooks**: shell commands from `hvm.yaml`, run in the guest as the default user. `on_create` runs once per root disk
  (after a create or a rebuild), `on_data_create` once per data disk, `on_start` on every boot, `on_secrets` after new
  secrets reach a running workspace. A start returns after them, its output streaming; a hook that fails leaves the
  workspace running with `create_pending` or `data_create_pending` true, and the next start runs it again.
- **Data disk**: an optional second disk (`data:` in `hvm.yaml`, mounted at `/home` by default) that survives a
  rebuild of the image. Dropping it takes `dropData` on apply.
- **Snapshot**: a labelled copy of a workspace's disks, root and data, kept on the host with the workspace's spec and
  secrets. It outlives its workspace. `clone` makes a new stopped workspace from it; `restore` puts its disks back into
  a stopped workspace. Its `state` is `creating` while the copy runs, then `ready`.
- **Apply**: what `hvm apply` does. It plans from the workspace as it is and the files sent (create, stop, rebuild,
  resize, secrets, start), then runs the plan. The module writes the files to a private temporary folder on the Argus
  server's machine and runs `hvm --context <name> apply -f hvm.yaml` there. The two files are the whole build context,
  and the same two files make the same context digest, so an unchanged apply rebuilds nothing.
- **Secrets**: `hvm.yaml` declares them by name; `hvm.secrets.yaml` (sent as `secrets`) says where each value comes
  from. hvm resolves them on the Argus server's machine and stores them in the workspace.

## Examples

Every call below goes to the current context; add `?context=<name>` to any route under `/ws`, `/snapshots`,
`/version`, `/apply` and `/secrets` to act on another. Errors come in Fastify's shape:

```json
{
  "statusCode": 409,
  "code": "WORKSPACES_CONFLICT",
  "error": "Conflict",
  "message": "wrong workspace state: workspace is running"
}
```

### Contexts: list them, switch the current one

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/contexts
```

```json
[
  { "name": "default", "ssh": null, "socket": "/run/hvm/hvmd.sock", "user": null, "current": false },
  { "name": "aperture", "ssh": "ssh://root@hvm.example.com", "socket": "/run/hvm/hvmd.sock", "user": null, "current": true }
]
```

Switch the current context, as `hvm context use` does. It changes hvm's contexts file, so the `hvm` command line on the
server's machine switches too. The answer is every context, the new current one marked:

```sh
curl -s -X PUT -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"name":"default"}' http://127.0.0.1:7700/api/workspaces/contexts/current
```

An unknown name is refused with hvm's own message: 400 `WORKSPACES_BAD_REQUEST`, `unknown context "nope"`.

Add a remote host (`hvm context add`), and forget it (`hvm context rm`; its workspaces keep running there). Both answer
every context:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"name":"vmbox","url":"ssh://root@vm.example.com"}' http://127.0.0.1:7700/api/workspaces/contexts
curl -s -X DELETE -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/contexts/vmbox
```

A request naming a context hvm does not know answers 404:

```json
{
  "statusCode": 404,
  "code": "WORKSPACES_UNKNOWN_CONTEXT",
  "error": "Not Found",
  "message": "no hvm context \"nope\" (there is default, aperture)"
}
```

The host's hvmd and VM versions:

```sh
curl -s -H "Authorization: Bearer $(argus token)" 'http://127.0.0.1:7700/api/workspaces/version?context=aperture'
```

```json
{ "hvmd": "v0.7.0", "firecracker": "v1.13.1", "kernel": "6.1.141" }
```

### Apply a workspace from hvm.yaml and Dockerfile.hvm

The files go as text in a JSON body; `jq` builds it from the files on disk. `secrets` (the text of
`hvm.secrets.yaml`), `dryRun`, `dropData` and `noStart` are optional. `-N` shows the lines as they come:

```sh
jq -n --rawfile yaml hvm.yaml --rawfile dockerfile Dockerfile.hvm '{yaml: $yaml, dockerfile: $dockerfile}' |
  curl -sN -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
    -d @- 'http://127.0.0.1:7700/api/workspaces/apply?context=aperture'
```

The answer is `application/x-ndjson`: each line hvm printed as `{log, stream}`, then `{exit}`, hvm's exit code. Here a
first apply, the build output cut:

```json
{"log":"plan for demo:","stream":"stdout"}
{"log":"  create: no such workspace","stream":"stdout"}
{"log":"  start","stream":"stdout"}
{"log":"apply: create","stream":"stdout"}
{"log":"created demo (f3a9c2e1)","stream":"stdout"}
{"log":"apply: start","stream":"stdout"}
{"log":"hvm: on_data_create 1/1: git clone https://github.com/acme/app ~/app","stream":"stdout"}
{"log":"started demo","stream":"stdout"}
{"log":"applied demo","stream":"stdout"}
{"exit":0}
```

Read the last line: `{"exit":0}` is success. A failed step ends with `hvm: ...` lines on `stderr` and `{"exit":1}`;
fix the cause and apply again, which plans from where the workspace is. `{"exit":null}` follows a line starting
`argus: ` when hvm could not be run at all. Run with `"dryRun": true` first to see only the plan. A `hvm.yaml` that is
not a mapping, has no `name`, or sets `build.context` or `build.dockerfile` is refused before anything runs: 400
`WORKSPACES_BAD_REQUEST`.

Resolve and deliver the secrets alone (`hvm secrets`), or with `"check": true` only report whether each resolves. The
answer has the same form:

```sh
jq -n --rawfile yaml hvm.yaml --rawfile secrets hvm.secrets.yaml '{yaml: $yaml, secrets: $secrets, check: true}' |
  curl -sN -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
    -d @- http://127.0.0.1:7700/api/workspaces/secrets
```

### Inspect, stop, start, suspend, logs, remove

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/ws
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/ws/demo
```

The list of `/ws` may be up to a minute old: one list per host is kept and shared by everyone who asks (the `Age`
header says how many seconds old it is). A change made through this server (start, stop, suspend, apply, ...) drops it, so
the next list has the change; one made elsewhere, with `hvm` in a terminal say, may show up to a minute later. Add
`?fresh=true` to ask the host now. `/ws/demo` always asks the host.

`/ws` answers an array of workspaces, `/ws/demo` one, as hvmd reports it (here trimmed to the main fields):

```json
{
  "id": "f3a9c2e1",
  "name": "demo",
  "state": "running",
  "last_error": "",
  "vcpus": 2,
  "memory_mib": 4096,
  "disk_gib": 10,
  "data_mount": "/home",
  "data_gib": 10,
  "address": "172.16.0.10/30",
  "default_user": "dev",
  "create_pending": false,
  "data_create_pending": false,
  "workdir": "~/app"
}
```

Stop it, with `?grace=` for the guest's time to shut down (default 10 s); the answer is the workspace, `stopped`:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" \
  'http://127.0.0.1:7700/api/workspaces/ws/demo/stop?grace=30s'
```

Start it. The answer streams as hvmd gives it (`application/x-ndjson`): each hook output line as `{log}`, then the
workspace as `{workspace}`, or `{error}` when the start failed. The status is 200 either way once the stream has begun,
so read the last line. (The answer's schema also lists `unchanged`: hvmd's event type sets it only for a secrets
delivery that changed nothing, so a start never sends it.)

```sh
curl -sN -X POST -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/ws/demo/start
```

Here with the workspace trimmed:

```json
{"log":"hvm: on_start 1/1: ~/app/scripts/warm-cache"}
{"workspace":{"id":"f3a9c2e1","name":"demo","state":"running","last_error":"","address":"172.16.0.10/30","default_user":"dev"}}
```

Suspend it (answers the workspace, `suspended`; `start` resumes it), read its console log (`text/plain`; with
`?follow=true` the answer stays open and grows), and remove it (204; a running one only with `force=true`; its
snapshots stay):

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/ws/demo/suspend
curl -sN -H "Authorization: Bearer $(argus token)" 'http://127.0.0.1:7700/api/workspaces/ws/demo/logs?follow=true'
curl -s -X DELETE -H "Authorization: Bearer $(argus token)" 'http://127.0.0.1:7700/api/workspaces/ws/demo?force=true'
```

### Guest disk usage for Nuit

Call `GET /api/workspaces/disks?context=box` on each connected Argus server for each relevant HVM context.
Omitting `context` selects that server's current context. Join to `GET /ws` by server, context and workspace
`id`. An older server may return 404. Keep the workspace list usable if disk monitoring is unavailable.

```sh
curl -s -H "Authorization: Bearer $(argus token)" 'http://127.0.0.1:7700/api/workspaces/disks?context=box'
```

```json
{
  "context": "box",
  "checkedAt": "2026-12-22T18:00:00.000Z",
  "warningPercent": 85,
  "workspaces": [
    {
      "id": "f3a9c2e1",
      "name": "demo",
      "state": "running",
      "warning": true,
      "disks": [
        {
          "mount": "/",
          "totalBytes": 10240000,
          "usedBytes": 8268800,
          "availableBytes": 1459200,
          "usePercent": 85,
          "measuredAt": "2026-12-22T17:59:50.000Z",
          "status": "fresh",
          "reason": null
        },
        {
          "mount": "/home",
          "totalBytes": 1024000,
          "usedBytes": 921600,
          "availableBytes": 51200,
          "usePercent": 95,
          "measuredAt": "2026-12-22T17:58:50.000Z",
          "status": "stale",
          "reason": "timeout"
        }
      ]
    },
    {
      "id": "b94ab106",
      "name": "sleeping",
      "state": "stopped",
      "warning": null,
      "disks": [
        {
          "mount": "/",
          "totalBytes": null,
          "usedBytes": null,
          "availableBytes": null,
          "usePercent": null,
          "measuredAt": null,
          "status": "unavailable",
          "reason": "not_running"
        }
      ]
    }
  ]
}
```

- Each VM has its root and any HVM data mount. Byte counts come from guest filesystems. Reserved blocks explain
  why used plus available may be smaller than total. Like GNU df, percentage rounds up from
  `100 * usedBytes / (usedBytes + availableBytes)`.
- `warning` is true if **any fresh** disk is at least 85% full, false if **all** are fresh and below 85%,
  otherwise null. Highlight only fresh disks at or above the threshold. A stale sample retains its own timestamp
  and values. Unavailable fields are null. Never render missing data as zero.
- `checkedAt` is the response time. `measuredAt` is the last successful observation, in UTC. Poll about once a
  minute. Expire readings locally after 120 seconds even if requests stop. Suppress alerts if the server or
  context disconnects. A failed refresh or a non-running VM invalidates freshness immediately.
- `reason` is null for fresh samples. Other values include `not_running`, `pending`, `timeout`, `probe_failed`,
  `mount_missing` and `expired`. A pending probe may finish after the response. Retry the GET after a few seconds.
  Inventory errors use the existing HTTP error shape. Discard local alerts on inventory errors.

### Run a command to its end

`POST /ws/<name>/exec` runs a command in a running workspace and answers when it ends. Give the command as `argv` (no
shell) or as `line` (run as `sh -c LINE`), one of them. `user` (default: the workspace's default user), `dir` (default:
`workdir` of `hvm.yaml`, else the image's `WORKDIR`, else the home), `env`, `stdin` and `timeoutMs` are optional.

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"line":"cd ~/app && npm test","timeoutMs":600000}' http://127.0.0.1:7700/api/workspaces/ws/demo/exec
```

```json
{ "code": 0, "stdout": "144 passing (2s)\n", "stderr": "", "timedOut": false, "truncated": false }
```

With stdin, a user, and variables:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"argv":["tee","/tmp/note"],"user":"root","env":{"LANG":"C.UTF-8"},"stdin":"hello\n"}' \
  http://127.0.0.1:7700/api/workspaces/ws/demo/exec
```

```json
{ "code": 0, "stdout": "hello\n", "stderr": "", "timedOut": false, "truncated": false }
```

How to read the answer:

- `code` is the command's exit code. A command that fails still answers 200, with its code and its `stderr`.
- `code: null` with `timedOut: true`: it ran past `timeoutMs` and was cut off.
- `code: null` with `error`: it could not run or finish, for example
  `exec: "nope": executable file not found in $PATH`.
- `truncated: true`: `stdout` or `stderr` passed 8 MiB and was cut there.
- A refusal before the command starts comes as an error answer: 404 for an unknown workspace, 409 when it is not
  running, 400 when both or neither of `argv` and `line` are given, 503 when the host cannot be reached.

### An interactive command: the exec WebSocket

`ws://127.0.0.1:7700/api/workspaces/ws/<name>/exec/stream` runs one command and joins it to the socket. The command
goes in the query: `argv` (repeated for each argument) or `line`, and `user`, `dir`, `pty`, `cols`, `rows`, `context`.
With `pty=true` it gets a terminal (`xterm-256color`, 80x24 unless `cols` and `rows` say otherwise), for a shell or an
editor in xterm.js.

The messages:

- from the server, binary: the command's stdout (with a pty, everything the terminal shows);
- from the server, text, JSON: `{"started":true}` once the command runs, `{"stderr":"<base64>"}` for its stderr, and
  at the end `{"exit":<code>}` or `{"error":"<why>"}`, after which the server closes with 1000;
- to the server, binary: the command's stdin;
- to the server, text, JSON: `{"resize":[cols,rows]}` and `{"eof":true}` (closes its stdin). Text that is not JSON,
  a JSON array, and an object with neither `"eof":true` nor a `resize` array close the socket with 1003. JSON that is
  not an object (a number, a string, `null`) and a `resize` whose first two items are not both numbers are ignored.

Messages sent before `{"started":true}` are kept and delivered once the command runs, in order. When the
command cannot start, the server sends `{"error":{"statusCode":...,"code":...,"error":...,"message":...}}` and closes
with 1013 when the host cannot be reached (503), else 1008; an unexpected failure is
`{"statusCode":500,"code":"WORKSPACES_INTERNAL","error":"Internal Server Error","message":"internal error"}`. Closing
the socket ends the command.

A browser cannot set the `Authorization` header on a WebSocket, so it offers the token as the subprotocol
`argus-token.<token>` beside one more protocol, which the server selects. In Node 26, which has `WebSocket` built in:

```js
const token = '<the output of argus token>'
const url =
  'ws://127.0.0.1:7700/api/workspaces/ws/demo/exec/stream?argv=bash&argv=-l&pty=true&cols=120&rows=40&context=aperture'
const ws = new WebSocket(url, ['argus', `argus-token.${token}`])
ws.binaryType = 'arraybuffer'
ws.onmessage = (event) => {
  if (typeof event.data !== 'string') return process.stdout.write(Buffer.from(event.data)) // the terminal
  const message = JSON.parse(event.data)
  if (message.started) {
    ws.send(new TextEncoder().encode('ls ~/app\n')) // typed into the shell
    ws.send(JSON.stringify({ resize: [100, 30] }))
    ws.send(new TextEncoder().encode('exit\n'))
  } else if ('exit' in message) console.log('exit code', message.exit) // {"exit":0}, then the socket closes
  else if ('error' in message) console.error(message.error)
}
```

A client that can set headers may send `Authorization: Bearer <token>` instead.

### Snapshots: take, clone, restore

Take one (a running workspace pauses for the copy), list them, and make a new stopped workspace from one:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"workspace":"demo","label":"before-upgrade"}' http://127.0.0.1:7700/api/workspaces/snapshots
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/snapshots
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"name":"demo-copy"}' http://127.0.0.1:7700/api/workspaces/snapshots/before-upgrade/clone
```

The first answers the snapshot, the second an array of them, the third the new workspace (`demo-copy`, `stopped`;
start it with `POST /ws/demo-copy/start`):

```json
{ "label": "before-upgrade", "source": "demo", "state": "ready", "size_gib": 20, "created_at": "2026-11-24T11:00:00Z" }
```

Roll a workspace back: stop it, restore the snapshot's disks into it, start it again:

```sh
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{}' http://127.0.0.1:7700/api/workspaces/ws/demo/stop
curl -s -X POST -H "Authorization: Bearer $(argus token)" -H 'content-type: application/json' \
  -d '{"label":"before-upgrade"}' http://127.0.0.1:7700/api/workspaces/ws/demo/restore
curl -sN -X POST -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/ws/demo/start
```

Delete a snapshot (204):

```sh
curl -s -X DELETE -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/workspaces/snapshots/before-upgrade
```

### From another module

Name it in that module's `package.json`:

```json
{ "argus": { "name": "ci", "core": "^0.2.0", "needs": { "modules": { "workspaces": "^0.1.0" } } } }
```

Then, in its code:

```ts
const { workspaces } = app.modules

const code = await workspaces.apply(
  { yaml, dockerfile }, // the text of hvm.yaml and Dockerfile.hvm
  { context: 'aperture', onLine: (line) => app.log.info({ line }, 'hvm apply') },
)
if (code !== 0) throw new Error(`hvm apply exited with ${String(code)}`)

const result = await workspaces.exec('demo', { line: 'cd ~/app && npm test', timeoutMs: 600_000 }, 'aperture')
// { code: 0, stdout: '144 passing (2s)\n', stderr: '', timedOut: false, truncated: false }

try {
  await workspaces.get('nope', 'aperture')
} catch (err) {
  // an HvmdError: statusCode 404, code 'WORKSPACES_NOT_FOUND', message 'no such workspace: nope'
}
```

## API for other modules

The type is `WorkspacesApi`, added to `ArgusModules`. Refusals are `HvmdError`s, with `statusCode`, `code` and
`message` as the error answers above show them; the module exports `HvmdError` as a type only, so check `err.code`
rather than `instanceof`. A call naming a context hvm does not know fails with 404 `WORKSPACES_UNKNOWN_CONTEXT`.
`list`, `get`, `exec`, `apply` and `hvmd` reject with these errors, never throw them. None of them touches a store.

```ts
contexts(): HvmContext[]
```

hvm's contexts, `default` first, then the stored ones by name, as `GET /contexts` answers them
(`{ name, ssh, socket, user, current }`). Reads hvm's contexts file; throws 502 `WORKSPACES_CONTEXTS_UNREADABLE` when it cannot be read or parsed.

```ts
list(context?: string): Promise<unknown>
get(name: string, context?: string): Promise<unknown>
```

The context's workspaces, or one of them, as hvmd reports them (the shapes of `GET /ws` and `GET /ws/<name>`). Reject
with an `HvmdError`: 404 `WORKSPACES_NOT_FOUND`, 503 `WORKSPACES_UNAVAILABLE` when the host cannot be reached.

```ts
exec(name: string, command: ExecCommand, context?: string): Promise<ExecResult>
// ExecCommand: { argv?: string[]; line?: string; user?: string; dir?: string;
//                env?: Record<string, string>; stdin?: string; timeoutMs?: number }
// ExecResult:  { code: number | null; stdout: string; stderr: string;
//                timedOut: boolean; truncated: boolean; error?: string }
```

Runs a command in a running workspace to its end, as `POST /ws/<name>/exec` does, and resolves with its result, read
as shown under Examples. Rejects with an `HvmdError` when the command cannot start (404, 409 not running, 503), and
with 400 `WORKSPACES_BAD_REQUEST` when both or neither of `argv` and `line` are given. No size
limit applies to `stdin` here beyond memory; `stdout` and `stderr` are cut at 8 MiB each.

```ts
apply(files: Files, opts?: { context?: string; dryRun?: boolean; dropData?: boolean; noStart?: boolean;
                             onLine?: (line: string) => void }): Promise<number | null>
// Files: { yaml: string; dockerfile?: string; secrets?: string }
```

Runs `hvm apply` on the files' text, as `POST /apply` does, handing each line hvm prints (stdout and stderr alike) to
`onLine`. Resolves with hvm's exit code, 0 when it all went, `null` when a signal ended it. Rejects with a 400
`HvmdError` for a `hvm.yaml` the module refuses or a missing `dockerfile`, and with the spawn error when the `hvm`
command line cannot be run. It resolves secret sources on the Argus server's machine, as described under Security.

```ts
hvmd(method: string, path: string, opts?: { context?: string; body?: unknown }): Promise<unknown>
```

A call to any route of hvmd's own API (`api/api.go` in hvm), `path` the full path, starting `/v1/`, with its query
(it is sent as given: `/workspaces` is not a route), `body` sent as JSON.
Resolves with the answer parsed as JSON, or `null` for an empty one. Rejects with an `HvmdError` carrying hvmd's status
and message (codes as under Failure modes). It is for answers that are one JSON value: the answer of a streamed route
(`start`, `logs`) is not, and parsing it rejects with a `SyntaxError`. It sends no `Upgrade`, so the routes that need
one (`exec`, `connect`) are out of its reach.

## Events

Not applicable: the module offers nothing to subscribe to. A caller follows a slow action through its streamed answer
(`start`, `apply`, `secrets`, `logs?follow=true`) or `onLine`.

## Settings

```json
"modules": {
  "workspaces": {
    "settings": {
      "hvm": "/home/me/.local/bin/hvm",
      "ssh": "/usr/bin/ssh",
      "sshOptions": [
        "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
        "-o", "ControlMaster=auto", "-o", "ControlPath=/tmp/argus-hvm-%C", "-o", "ControlPersist=300",
        "-i", "/home/me/.ssh/id_ed25519_hvm"
      ]
    }
  }
}
```

- `hvm`: the `hvm` command line, run for apply, secrets and the `hvm context` commands. Set it when `hvm` is not on
  the server's `PATH`.
- `ssh`: the ssh the module runs to reach a remote context's hvmd for every other route. Set it to use another ssh
  binary.
- `sshOptions`: given to that ssh before the host. A value replaces the whole default list, so keep `BatchMode=yes`
  (ssh never waits for a password) and the `ControlMaster` options (one ssh session per host, reused by later requests
  for five minutes) unless you mean to drop them; the example keeps them and adds a key for the hosts. These options do not reach the `hvm` command line, which runs its own
  plain `ssh -T` for apply and secrets: `~/.ssh/config` of the server's user is where to set options for both.
- `contextsFile`: hvm's contexts file. Leave it out unless hvm's file is somewhere the default rule does not find. It
  must be the file hvm itself uses: `hvm context add/use/rm` change hvm's own file, and `hvm --context` resolves names
  from it.

The environment of the Argus server counts as well: `XDG_CONFIG_HOME` moves the contexts file, `HVM_CONTEXT`
overrides the current context (then `PUT /contexts/current` changes the file but not `current`), and `HVM_SOCKET`
moves the `default` socket. Settings take effect when the server starts again.

## Storage

Disk samples and retry times live in memory per HVM endpoint, context and VM ID. Restarting Argus clears them.
Other storage belongs to hvm or is temporary.

- hvm's contexts file, read on each request; `POST /contexts`, `PUT /contexts/current` and `DELETE /contexts/<name>`
  change it through `hvm context`.
- For each apply or secrets call, a folder `argus-hvm-XXXXXX` in the system's temporary folder, readable by the
  server's user only (mode 0700), holding while hvm runs `hvm.yaml` (0644), `Dockerfile.hvm` (0644; apply only, a
  secrets call writes none) and, when sent, `hvm.secrets.yaml` (0600), removed after.
- ssh's control sockets, `/tmp/argus-hvm-%C` with the default `sshOptions`, one per host, gone five minutes after
  their last use.

The workspaces, their disks and the snapshots live on each host, kept by its hvmd; they outlive the Argus server and
are hvm's, so the `hvm` command line sees the same ones.

## Failure modes

The disks endpoint samples on demand. A guest failure affects only that VM or mount. The module runs at most three
probes at once across contexts. A report probes a running VM whose last sample is a minute old or more, and each
report has the next samples taken once, 40 seconds later: a client that polls about once a minute finds them ready,
some twenty seconds old, and nothing is probed once nobody asks. Inventory and each probe have separate
four-second deadlines. After inventory, the response waits up to 4.5 seconds for probes. Remaining probes can
finish in the background. Non-running workspaces never receive an exec. Only the authenticated operator route
is exposed for this operation. Existing list and inspect requests never trigger sampling.

- **Start**: the module reaches nothing when it starts and needs no store and no module. It fails to start when its
  settings do not fit the schema, or when Node cannot find its own dependency `yaml`. That belongs in
  `modules/workspaces/node_modules`, where `argus install` and `argus update` put it (for a clone made by hand, run
  `npm install` in its folder); the core does not provide it, though a core installed with its development tools
  happens to have a copy. Then every path under `/api/workspaces/` answers 503 `ARGUS_MODULE_FAILED`.
- **A host that cannot be reached**: 503 `WORKSPACES_UNAVAILABLE`, with ssh's own reason:
  `cannot reach hvmd of context aperture: ssh: connect to host hvm.example.com port 22: Connection refused`; for
  `default`, `hvmd of context default: connect ENOENT /run/hvm/hvmd.sock`. On the exec WebSocket it closes with 1013.
- **One connection per request**: each request opens its own connection to hvmd, over its own ssh for a remote
  context. With the default `sshOptions`, ssh's ControlMaster keeps one ssh session per host and the requests share it,
  so only the first request in five minutes pays for the ssh handshake. `ConnectTimeout=10` bounds a connect; the
  module sets no other time limit on hvmd's answers, so a host that hangs keeps the request waiting; only the list of
  workspaces is given up after 15 seconds (504 `WORKSPACES_TIMEOUT`).
- **Lists of workspaces are shared**: `GET /ws` and `GET /disks` use one list per host, kept for a minute and refreshed
  once, 40 seconds after `GET /ws` asked. When that refresh fails the list is dropped, so the next request asks the
  host and answers its failure.
- **hvmd's refusals** keep hvmd's status and message: 400 `WORKSPACES_BAD_REQUEST`, 403 `WORKSPACES_FORBIDDEN`, 404
  `WORKSPACES_NOT_FOUND` (`no such workspace: nope`), 409 `WORKSPACES_CONFLICT` (wrong state, busy, a name taken), 5xx
  `WORKSPACES_HVMD_FAILED` (502 when the guest or a hook failed), any other status `WORKSPACES_<status>`.
- **Unknown context**: 404 `WORKSPACES_UNKNOWN_CONTEXT`, naming the contexts there are. When `$HVM_CONTEXT` or the
  contexts file's `current` names a context that does not exist, no context is current: `GET /contexts` marks none,
  and every request without `?context=` answers this 404 with the message `no hvm context "" (there is ...)`. Name
  the context with `?context=`, or fix the current one with `PUT /contexts/current` (which cannot help while
  `$HVM_CONTEXT` is set).
- **Bad input**: 400 `FST_ERR_VALIDATION` from the schemas (a workspace name that is not a DNS label, a `grace` that is
  not one whole number followed by `ms`, `s`, `m` or `h`: `1m30s` and `1.5s` are refused); 400
  `WORKSPACES_BAD_REQUEST` for an exec without exactly one of `argv` and `line`, a refused `hvm.yaml`, or `hvm context`
  refusing (its message without `hvm: `).
- **Sizes**: the apply and secrets bodies up to 4 MiB, each file's text up to 1 Mi characters; an exec's body up to
  12 MiB, its `stdin` up to 8 Mi characters; every other body up to the server's 1 MiB (413
  `FST_ERR_CTP_BODY_TOO_LARGE`). Exec's `stdout` and `stderr` are
  kept up to 8 MiB each (`truncated`). A frame from the guest over 2 MiB ends the command with an `error`.
- **Streams**: `start`, `apply`, `secrets` and `logs` answer 200 once they begin; a failure after that is in the
  stream (`{error}` for start, a nonzero `{exit}` for apply and secrets). A connection lost mid-stream ends the answer
  early.
- **The caller leaving**: a client that leaves a `POST /ws/<name>/exec` before it ended ends its command, as closing
  the exec WebSocket does. An apply or secrets call goes on to its end: a build cut off half-way helps nobody.
- **hvm missing or failing**: apply and secrets answer `{"log":"argus: spawn hvm ENOENT","stream":"stderr"}` then
  `{"exit":null}`; the `hvm context` routes answer 503 `WORKSPACES_HVM_MISSING`. A contexts file that is not YAML the
  module can read makes every route answer 502 `WORKSPACES_CONTEXTS_UNREADABLE`, naming the file.

## Security

The Argus token gives a shell in every workspace on every host hvm knows. A caller with it can run any command as any
guest user, root included, read every exported secret through a command's environment, replace or delete workspaces
and snapshots, and add a context, after which the server connects over ssh to that host with the keys and
`~/.ssh/config` of the user the Argus server runs as. On a host where that user is root, hvmd lets it list every
owner's workspaces, and `hvmd()` from another module can pass `?owner=` or reach any hvmd route, `GET /v1/ssh-key`
(the owner's ssh key pair) included. Give the token only to whoever may own all of that.

Apply and secrets resolve secret sources (`env`, `file`, `command`) on the Argus server's machine, as the user it runs
as: `hvm.yaml` and `hvm.secrets.yaml` sent to it can read any file that user can read and run any command as that user,
and a declared secret without a source reads the server's environment variable of the same name. The values then sit
in the workspace, where an exec reads them back. Send only files you would run on that machine yourself.

`build.context` (other than `.`) and `build.dockerfile` (other than `Dockerfile.hvm`) are refused because hvm packs the
build context from the server's own disk: `build.context: /` would send the whole disk of the server's machine to the
host and let the Dockerfile copy any of it into the image. The two files sent are the whole build context.

The temporary folder is readable by the server's user only, and is removed after each call. The module logs nothing of
its own and never prints the token.

AI agents (through the gateway that gives them the routes marked `schema.agent`) may call, with `read` on the module,
`GET /api/workspaces/contexts`, `/version`, `/ws`, `/ws/:name`, `/ws/:name/logs` and `/snapshots`; with `write`, also
`POST /api/workspaces/ws/:name/start`, `/stop`, `/suspend`, `/restore` and `/exec`, `POST /api/workspaces/snapshots`,
`POST /api/workspaces/snapshots/:label/clone` and `POST /api/workspaces/apply`, on any workspace of any context. The
editing of contexts, the deletes, `/secrets` and the exec WebSocket are not open to them.

## Not for

- Copying a source tree into a workspace: there is no file transfer, and the build context is the two files. Clone the
  sources in the Dockerfile or in an `on_data_create` hook, or write a text file with `tee` and `stdin` (text only,
  within 8 MiB); for more, use `hvm ssh-config` and rsync from a machine with hvm.
- Reaching a port in the guest, or an ssh login: the module offers neither; use `hvm forward` and `hvm ssh`.
- Creating, rebuilding or resizing by hand: there are no routes for `hvm create`, `rebuild` or `resize`; apply plans
  them.
- A terminal that outlives its connection: the exec WebSocket ends its command when it closes; run long work as a
  systemd unit in the image, or detached with `setsid`.
- Callers who should not have a shell on the hosts: the token is all or nothing.
