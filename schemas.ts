// The shapes of the workspaces module's routes: hvmd's own (api/api.go in hvm) as it answers them, and the module's.
// Answers go out as hvmd gave them; these schemas document them, with examples, and are not used to cut them down, so
// they are typed unknown (`passed`) and the handlers hand hvmd's answer on unread.
import { Type } from '@fastify/type-provider-typebox'
import type { TSchema } from '@fastify/type-provider-typebox'

// A schema that documents an answer passed on as hvmd gave it: its TypeScript type is unknown.
const passed = (schema: TSchema) => Type.Unsafe<unknown>(schema)

const NAME = '^[a-z]([a-z0-9-]{0,29}[a-z0-9])?$'

const Name = Type.String({
  pattern: NAME,
  description: 'A workspace name: a DNS label of at most 31 characters.',
})

export const ContextQuery = Type.Object(
  {
    context: Type.Optional(
      Type.String({
        pattern: NAME,
        description: 'The hvm context, the host, to act on: a name from GET /contexts. Without it, the current one.',
      }),
    ),
  },
  { additionalProperties: false },
)

export const ListQuery = Type.Object(
  {
    context: ContextQuery.properties.context,
    fresh: Type.Optional(
      Type.Boolean({ description: 'Ask the host now, instead of answering a list up to a minute old.' }),
    ),
  },
  { additionalProperties: false },
)

export const WorkspaceParams = Type.Object({ name: Name }, { additionalProperties: false })

export const Refusal = Type.Object(
  { statusCode: Type.Integer(), code: Type.String(), error: Type.String(), message: Type.String() },
  {
    examples: [
      {
        statusCode: 409,
        code: 'WORKSPACES_CONFLICT',
        error: 'Conflict',
        message: 'wrong workspace state: workspace is running',
      },
    ],
  },
)

const contextExample = {
  name: 'aperture',
  ssh: 'ssh://root@hvm.example.com',
  socket: '/run/hvm/hvmd.sock',
  user: null,
  current: true,
}

const Context = Type.Object(
  {
    name: Type.String(),
    ssh: Type.Union([Type.String(), Type.Null()], {
      description: 'ssh://[user@]host[:port]; null for default, the socket on this machine.',
    }),
    socket: Type.String({ description: "hvmd's socket on that host." }),
    user: Type.Union([Type.String(), Type.Null()], {
      description: 'The guest user hvm ssh logs in as; null for the default.',
    }),
    current: Type.Boolean({ description: 'The context a request without ?context= acts on.' }),
  },
  { examples: [contextExample] },
)

export const Contexts = Type.Array(Context, {
  examples: [
    [{ name: 'default', ssh: null, socket: '/run/hvm/hvmd.sock', user: null, current: false }, contextExample],
  ],
})

export const AddContext = Type.Object(
  {
    name: Name,
    url: Type.String({ pattern: '^ssh://', maxLength: 500, description: 'ssh://[user@]host[:port]' }),
    socket: Type.Optional(
      Type.String({ minLength: 1, maxLength: 500, description: "hvmd's socket there; default /run/hvm/hvmd.sock." }),
    ),
    user: Type.Optional(
      Type.String({ minLength: 1, maxLength: 100, description: 'The guest user hvm ssh logs in as.' }),
    ),
  },
  { additionalProperties: false, examples: [{ name: 'vmbox', url: 'ssh://root@vm.example.com' }] },
)

export const UseContext = Type.Object(
  { name: Type.String({ pattern: NAME }) },
  { additionalProperties: false, examples: [{ name: 'vmbox' }] },
)

export const ContextParams = Type.Object({ name: Type.String({ pattern: NAME }) }, { additionalProperties: false })

const Version = Type.Object(
  { hvmd: Type.String(), firecracker: Type.String(), kernel: Type.String() },
  { examples: [{ hvmd: 'v0.7.0', firecracker: 'v1.13.1', kernel: '6.1.141' }] },
)

const workspaceExample = {
  id: 'f3a9c2e1',
  name: 'demo',
  owner_uid: 0,
  index: 2,
  state: 'running',
  last_error: '',
  vcpus: 2,
  memory_mib: 2048,
  disk_gib: 10,
  dns: ['1.1.1.1'],
  data_mount: '/home',
  data_gib: 10,
  image_tag: 'hvm/demo:f3a9c2e1',
  firecracker_version: 'v1.13.1',
  kernel_path: '/var/lib/hvm/kernel/vmlinux',
  created_at: '2026-11-24T10:00:00Z',
  updated_at: '2026-11-24T10:05:00Z',
  address: '172.16.0.10/30',
  gateway: '172.16.0.9',
  unit: 'hvm-vm-f3a9c2e1.service',
  default_user: 'dev',
  host_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleKeyOnly',
  secrets: [{ name: 'PYPI_TOKEN', export: true }],
  hooks: { on_create: ['curl -fsSL https://example.com/install-tools | sh'] },
  create_pending: false,
  data_create_pending: false,
  context_digest: 'sha256:4be5f2d8c1a7e3b9f0d6a2c8e4b1f7a3d9c5e2b8f4a0d6c3e9b5f1a7d3c9e5b2',
  agent_protocol: 11,
  workdir: '~/app',
}

const Workspace = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    state: Type.String({ description: 'stopped, starting, running, stopping, suspending, suspended or snapshotting' }),
    last_error: Type.String({ description: "Why the last start or step failed; '' when it did not." }),
    vcpus: Type.Integer(),
    memory_mib: Type.Integer(),
    disk_gib: Type.Integer(),
    data_mount: Type.String({ description: "The data disk's mount; '' when there is none." }),
    data_gib: Type.Integer(),
    address: Type.String({ description: "The guest's address, with its prefix." }),
    default_user: Type.String(),
    create_pending: Type.Boolean({ description: 'on_create has yet to finish with every command at 0.' }),
    data_create_pending: Type.Boolean(),
  },
  {
    description: "A workspace as hvmd reports it (hvm inspect); hvmd's other fields come along.",
    examples: [workspaceExample],
  },
)

const Workspaces = Type.Array(Workspace, { examples: [[workspaceExample]] })

const Event = Type.Object(
  {
    log: Type.Optional(Type.String({ description: 'A line of build or hook output.' })),
    workspace: Type.Optional(Workspace),
    error: Type.Optional(Type.String()),
    unchanged: Type.Optional(
      Type.Boolean({
        description:
          "In hvmd's event type for a secrets delivery that found the secrets as stored and changed nothing; a start never sends it.",
      }),
    ),
  },
  {
    description:
      "One line of hvmd's stream (application/x-ndjson): output lines as {log}, then the workspace as it ended, or {error}.",
    examples: [{ log: 'hvm: on_start 1/1: ~/app/scripts/warm-cache' }, { workspace: workspaceExample }],
  },
)

export const StopQuery = Type.Object(
  {
    context: ContextQuery.properties.context,
    grace: Type.Optional(
      Type.String({
        pattern: '^[0-9]+(ms|s|m|h)$',
        description:
          'How long the guest has to shut down: one whole number followed by ms, s, m or h (30s, 2m); default 10s.',
      }),
    ),
  },
  { additionalProperties: false },
)

export const Restore = Type.Object(
  { label: Type.String({ minLength: 1, maxLength: 100 }) },
  { additionalProperties: false, examples: [{ label: 'before-upgrade' }] },
)

export const RemoveQuery = Type.Object(
  {
    context: ContextQuery.properties.context,
    force: Type.Optional(Type.Boolean({ description: 'Remove it while it runs.' })),
  },
  { additionalProperties: false },
)

export const LogsQuery = Type.Object(
  {
    context: ContextQuery.properties.context,
    follow: Type.Optional(Type.Boolean({ description: 'Keep the answer open and add the lines as they come.' })),
  },
  { additionalProperties: false },
)

const Logs = Type.String({
  description: "The workspace's console log, text/plain.",
  examples: ['[    0.000000] Linux version 6.1.141 ...\n[  OK  ] Started hvm-agent.service.\n'],
})

export const Removed = Type.Null({ description: 'Nothing: 204.', examples: [null] })

const execCommand = {
  argv: Type.Optional(
    Type.Array(Type.String({ maxLength: 100_000 }), {
      minItems: 1,
      maxItems: 1000,
      description: 'The program and its arguments.',
    }),
  ),
  line: Type.Optional(
    Type.String({ minLength: 1, maxLength: 100_000, description: 'A shell line, run as sh -c LINE; instead of argv.' }),
  ),
  user: Type.Optional(
    Type.String({ minLength: 1, maxLength: 100, description: "Who runs it; default the workspace's default user." }),
  ),
  dir: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 1000,
      description: "Where it starts: absolute or ~/...; default hvm.yaml's workdir.",
    }),
  ),
}

export const Exec = Type.Object(
  {
    ...execCommand,
    env: Type.Optional(
      Type.Record(Type.String({ pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }), Type.String({ maxLength: 100_000 }), {
        description: 'Variables added for it.',
      }),
    ),
    stdin: Type.Optional(
      Type.String({
        maxLength: 8 << 20,
        description: 'Its standard input, as text, up to 8 Mi characters; the whole request body may be up to 12 MiB.',
      }),
    ),
    timeoutMs: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 86_400_000,
        description: 'Cut it off after this long; the answer then says timedOut.',
      }),
    ),
  },
  { additionalProperties: false, examples: [{ line: 'cd ~/app && npm test', timeoutMs: 600_000 }] },
)

export const ExecResult = Type.Object(
  {
    code: Type.Union([Type.Integer(), Type.Null()], { description: 'Its exit code; null when it did not finish.' }),
    stdout: Type.String(),
    stderr: Type.String(),
    timedOut: Type.Boolean(),
    truncated: Type.Boolean({ description: 'stdout or stderr passed 8 MiB and was cut.' }),
    error: Type.Optional(Type.String({ description: 'Why it could not run or finish.' })),
  },
  { examples: [{ code: 0, stdout: '144 passing (2s)\n', stderr: '', timedOut: false, truncated: false }] },
)

export const ExecStreamQuery = Type.Object(
  {
    context: ContextQuery.properties.context,
    ...execCommand,
    pty: Type.Optional(Type.Boolean({ description: 'Give it a terminal: an interactive shell, an editor.' })),
    cols: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_535, description: 'With pty: its width.' })),
    rows: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_535, description: 'With pty: its height.' })),
  },
  { additionalProperties: false, examples: [{ argv: ['bash', '-l'], pty: true, cols: 120, rows: 40 }] },
)

const Snapshot = Type.Object(
  {
    label: Type.String(),
    source: Type.String({ description: 'The workspace it was taken from.' }),
    state: Type.String({ description: 'creating or ready' }),
    size_gib: Type.Integer(),
    created_at: Type.String(),
  },
  {
    description: "A snapshot as hvmd reports it; hvmd's other fields come along.",
    examples: [
      { label: 'before-upgrade', source: 'demo', state: 'ready', size_gib: 20, created_at: '2026-11-24T11:00:00Z' },
    ],
  },
)

const Snapshots = Type.Array(Snapshot, {
  examples: [
    [{ label: 'before-upgrade', source: 'demo', state: 'ready', size_gib: 20, created_at: '2026-11-24T11:00:00Z' }],
  ],
})

export const TakeSnapshot = Type.Object(
  { workspace: Name, label: Type.String({ minLength: 1, maxLength: 100 }) },
  { additionalProperties: false, examples: [{ workspace: 'demo', label: 'before-upgrade' }] },
)

export const SnapshotParams = Type.Object(
  { label: Type.String({ minLength: 1, maxLength: 100 }) },
  { additionalProperties: false },
)

export const Clone = Type.Object({ name: Name }, { additionalProperties: false, examples: [{ name: 'demo-copy' }] })

const yamlExample =
  'name: demo\nresources:\n  memory_mib: 4096\ndata: {}\nhooks:\n  on_data_create: [git clone https://github.com/acme/app ~/app]\n'
const dockerfileExample =
  'FROM ubuntu:24.04\nRUN apt-get update && apt-get install -y git nodejs npm\nRUN useradd -m dev\nUSER dev\n'

export const Apply = Type.Object(
  {
    yaml: Type.String({
      minLength: 1,
      maxLength: 1 << 20,
      description: 'hvm.yaml, as text. It may not set build.context or build.dockerfile.',
    }),
    dockerfile: Type.String({
      minLength: 1,
      maxLength: 1 << 20,
      description: 'Dockerfile.hvm, as text: the whole build context, with hvm.yaml.',
    }),
    secrets: Type.Optional(
      Type.String({
        maxLength: 1 << 20,
        description: "hvm.secrets.yaml, as text: where each declared secret comes from on the Argus server's machine.",
      }),
    ),
    dryRun: Type.Optional(Type.Boolean({ description: 'Print the plan, run nothing.' })),
    dropData: Type.Optional(
      Type.Boolean({ description: 'Allow a rebuild to drop the data disk the YAML no longer declares.' }),
    ),
    noStart: Type.Optional(Type.Boolean({ description: 'Leave the workspace stopped.' })),
  },
  { additionalProperties: false, examples: [{ yaml: yamlExample, dockerfile: dockerfileExample }] },
)

export const Secrets = Type.Object(
  {
    yaml: Apply.properties.yaml,
    secrets: Apply.properties.secrets,
    check: Type.Optional(Type.Boolean({ description: 'Only say whether each secret resolves; send nothing.' })),
  },
  {
    additionalProperties: false,
    examples: [{ yaml: 'name: demo\nsecrets:\n  - name: PYPI_TOKEN\n    export: true\n', check: true }],
  },
)

export const CliLine = Type.Object(
  {
    log: Type.Optional(Type.String({ description: 'A line the hvm command line printed.' })),
    stream: Type.Optional(Type.Union([Type.Literal('stdout'), Type.Literal('stderr')])),
    exit: Type.Optional(
      Type.Union([Type.Integer(), Type.Null()], { description: "The last line: hvm's exit code, 0 when it all went." }),
    ),
  },
  {
    description: 'One line of the answer (application/x-ndjson): each line hvm printed as {log, stream}, then {exit}.',
    examples: [{ log: 'plan for demo:', stream: 'stdout' }, { log: 'applied demo', stream: 'stdout' }, { exit: 0 }],
  },
)

// The answers passed on as hvmd gave them.
export const Passed = {
  Version: passed(Version),
  Workspace: passed(Workspace),
  Workspaces: passed(Workspaces),
  Event: passed(Event),
  Logs: passed(Logs),
  Snapshot: passed(Snapshot),
  Snapshots: passed(Snapshots),
}

const count = Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])
const disk = Type.Object({
  mount: Type.String(),
  totalBytes: count,
  usedBytes: count,
  availableBytes: count,
  usePercent: count,
  measuredAt: Type.Union([Type.String(), Type.Null()]),
  status: Type.Union([Type.Literal('fresh'), Type.Literal('stale'), Type.Literal('unavailable')]),
  reason: Type.Union([
    Type.Null(),
    Type.String({ enum: ['not_running', 'timeout', 'pending', 'probe_failed', 'mount_missing', 'expired'] }),
  ]),
})
export const DiskReport = Type.Object(
  {
    context: Type.String(),
    checkedAt: Type.String(),
    warningPercent: Type.Integer(),
    workspaces: Type.Array(
      Type.Object({
        id: Type.String(),
        name: Type.String(),
        state: Type.String(),
        warning: Type.Union([Type.Boolean(), Type.Null()], {
          description: 'True when any fresh disk is full enough to warn. Null if incomplete and no fresh disk warns.',
        }),
        disks: Type.Array(disk),
      }),
    ),
  },
  {
    examples: [
      {
        context: 'box',
        checkedAt: '2026-12-22T18:00:00.000Z',
        warningPercent: 85,
        workspaces: [
          {
            id: 'f3a9c2e1',
            name: 'demo',
            state: 'running',
            warning: true,
            disks: [
              {
                mount: '/',
                totalBytes: 10240000,
                usedBytes: 8268800,
                availableBytes: 1459200,
                usePercent: 85,
                measuredAt: '2026-12-22T17:59:50.000Z',
                status: 'fresh',
                reason: null,
              },
            ],
          },
        ],
      },
    ],
  },
)
