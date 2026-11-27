// hvm's contexts: the hosts hvm can drive, each a remote hvmd reached over ssh, plus `default`, the hvmd socket on
// this machine. They are hvm's own, in its contexts file ($XDG_CONFIG_HOME/hvm/contexts.yaml, else
// ~/.config/hvm/contexts.yaml), so the hvm command line and this module see the same ones. The file is read on each
// request, so a change made with `hvm context ...` counts at once; changes from here go through `hvm context` too.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parse } from 'yaml'

export interface HvmContext {
  name: string
  ssh: string | null // ssh://[user@]host[:port]; null for `default`, the socket on this machine
  socket: string // hvmd's socket on that host
  user: string | null // the guest user `hvm ssh` logs in as; null for the image's default
  current: boolean
}

const DEFAULT = 'default'
const DEFAULT_SOCKET = '/run/hvm/hvmd.sock'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const set = (value: string | undefined): string | undefined => (value === undefined || value === '' ? undefined : value)

export function contextsFile(env: NodeJS.ProcessEnv = process.env): string {
  const config = set(env.XDG_CONFIG_HOME) ?? path.join(os.homedir(), '.config')
  return path.join(config, 'hvm', 'contexts.yaml')
}

// Every context, `default` first, then the stored ones by name; `current` marks the one hvm uses without --context:
// $HVM_CONTEXT, else the file's current, else default.
export function readContexts(file: string, env: NodeJS.ProcessEnv = process.env): HvmContext[] {
  let doc: unknown = {}
  try {
    doc = parse(fs.readFileSync(file, 'utf8')) ?? {}
  } catch (err) {
    if (!(isObject(err) && err.code === 'ENOENT')) throw err
  }
  const stored = isObject(doc) && isObject(doc.contexts) ? doc.contexts : {}
  const current = set(env.HVM_CONTEXT) ?? (isObject(doc) && typeof doc.current === 'string' ? doc.current : DEFAULT)
  const field = (entry: unknown, key: string): string | null =>
    isObject(entry) && typeof entry[key] === 'string' && entry[key] !== '' ? entry[key] : null
  const contexts: HvmContext[] = [
    {
      name: DEFAULT,
      ssh: null,
      socket: set(env.HVM_SOCKET) ?? DEFAULT_SOCKET,
      user: field(stored[DEFAULT], 'user'),
      current: current === DEFAULT,
    },
  ]
  for (const name of Object.keys(stored).toSorted()) {
    if (name === DEFAULT) continue
    const entry = stored[name]
    contexts.push({
      name,
      ssh: field(entry, 'ssh'),
      socket: field(entry, 'socket') ?? DEFAULT_SOCKET,
      user: field(entry, 'user'),
      current: current === name,
    })
  }
  return contexts
}
