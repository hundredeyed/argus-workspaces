import type { Static } from '@fastify/type-provider-typebox'

import type { HvmContext } from './contexts.ts'
import { runExec } from './exec.ts'
import { HvmdError, type Transport } from './hvmd.ts'
import { AHEAD_MS, hostKey, type Inventory } from './inventory.ts'
import type { DiskReport } from './schemas.ts'

type Report = Static<typeof DiskReport>
type Disk = Report['workspaces'][number]['disks'][number]
type Values = Pick<Disk, 'usedBytes' | 'totalBytes' | 'availableBytes' | 'usePercent'>
interface Guest {
  id: string
  name: string
  owner?: number
  state: string
  mounts: string[]
  revision: string
}
interface Entry {
  samples: Map<string, { at: number; values: Values }>
  problems: Map<string, string>
  next: number
  running: boolean
  revision: string
  lastSeen: number
  job?: Promise<undefined>
  cancel?: AbortController
}

const warningPercent = 85
const interval = 60000
const maxAge = 2 * interval
const parallel = 3
const deadline = 4000
const iso = (time: number) => new Date(time).toISOString()
const invalid = () => new HvmdError(502, 'WORKSPACES_HVMD_FAILED', 'Invalid workspace inventory')

function inventory(input: unknown): Guest[] {
  if (!Array.isArray(input)) throw invalid()
  const result: Guest[] = []
  for (const value of input as unknown[]) {
    if (!value || typeof value !== 'object' || !('id' in value) || !('name' in value) || !('state' in value))
      throw invalid()
    const { id, name, state } = value
    if (
      typeof id !== 'string' ||
      !id ||
      typeof name !== 'string' ||
      !/^[a-z]([a-z0-9-]{0,29}[a-z0-9])?$/.test(name) ||
      typeof state !== 'string'
    )
      throw invalid()
    const owner = 'owner_uid' in value ? value.owner_uid : undefined
    if (owner !== undefined && (typeof owner !== 'number' || !Number.isSafeInteger(owner) || owner < 0)) throw invalid()
    const mounts = ['/']
    const data = 'data_mount' in value ? value.data_mount : ''
    if (data !== '' && (typeof data !== 'string' || !data.startsWith('/') || data === '/' || /[\p{Cc}]/u.test(data)))
      throw invalid()
    if (data) mounts.push(data)
    if (!data && 'data_gib' in value && value.data_gib) throw invalid()
    result.push({
      id,
      name,
      owner,
      state,
      mounts,
      revision: JSON.stringify([name, owner, mounts, 'updated_at' in value ? value.updated_at : null]),
    })
  }
  return result
}

// HVM root and data are ext4 with whole KiB blocks. POSIX df prints one row per filesystem.
// Match actual mount points: a missing data mount can make df report the root a second time.
export function parseDisks(stdout: string, mounts: string[]) {
  const result = new Map<string, Values>()
  for (const line of stdout.split(/\r?\n/u)) {
    const fields = /^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(\/.*)$/u.exec(line)
    if (!fields) continue
    const mount = fields[4]
    if (!mount || !mounts.includes(mount)) continue
    const totalBytes = Number(fields[1]) * 1024
    const usedBytes = Number(fields[2]) * 1024
    const availableBytes = Number(fields[3]) * 1024
    const usable = usedBytes + availableBytes
    if (![totalBytes, usedBytes, availableBytes, usable].every(Number.isSafeInteger) || !usable || usable > totalBytes)
      continue
    // Round up as df does, excluding space reserved for the filesystem or privileged users.
    const denominator = BigInt(usable)
    const usePercent = Number((100n * BigInt(usedBytes) + denominator - 1n) / denominator)
    result.set(mount, { totalBytes, usedBytes, availableBytes, usePercent })
  }
  return result
}

type Probe = (context: HvmContext, vm: Guest, signal: AbortSignal) => Promise<string>
// ahead: for the sample taken before the next ask, a list kept since the last one is too old.
type List = (context: HvmContext, signal: AbortSignal, ahead: boolean) => Promise<unknown>

// How old a list the sample taken ahead may use: one refreshed ahead for GET /ws at about the same time.
const aheadListAge = 10000

// The promise's outcome, or a rejection once the signal aborts; what it waits for goes on.
function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(new Error('aborted'))
      },
      { once: true },
    )
    promise.then(resolve, reject)
  })
}

export function diskMonitor(transport: Transport, lists: Inventory) {
  return monitor(
    async (context, signal, ahead) =>
      (await until(lists.peek(context, ahead ? aheadListAge : undefined), signal)).value,
    async (context, vm, signal) => {
      const execute = (owner?: number) =>
        runExec(
          context,
          transport,
          vm.name,
          {
            argv: ['/bin/df', '-kP', ...vm.mounts],
            dir: '/',
            user: '',
            env: ['LC_ALL=C'],
          },
          { signal, maxOutputBytes: 16384, owner },
        )
      // A root hvmd caller can see other owners with the same workspace name. Unprivileged
      // callers can see only their own and hvmd explicitly rejects the owner parameter.
      const response = await execute(vm.owner === 0 ? undefined : vm.owner).catch((err: unknown) => {
        if (
          vm.owner &&
          err instanceof HvmdError &&
          err.statusCode === 403 &&
          err.message.includes('only root may pass owner')
        )
          return execute()
        throw err
      })
      // A missing second path can give exit 1 and a valid first row.
      if (
        response.truncated ||
        response.error ||
        response.code === null ||
        (response.code !== 0 && response.code !== 1)
      )
        throw new Error('Guest disk probe failed')
      return response.stdout
    },
  )
}

function disk(entry: Entry, mount: string, now: number): Disk {
  const sample = entry.samples.get(mount)
  const reason = !entry.running
    ? 'not_running'
    : (entry.problems.get(mount) ??
      (!sample ? 'pending' : now - sample.at >= maxAge || now < sample.at ? 'expired' : null))
  return {
    mount,
    ...(sample?.values ?? { totalBytes: null, usedBytes: null, availableBytes: null, usePercent: null }),
    measuredAt: sample ? iso(sample.at) : null,
    status: sample ? (reason ? 'stale' : 'fresh') : 'unavailable',
    reason,
  }
}

export function monitor(list: List, probe: Probe, now = Date.now, timeoutMs = deadline, aheadMs = AHEAD_MS) {
  const entries = new Map<string, Map<string, Entry>>()
  const loading = new Map<string, Promise<Guest[]>>()
  const ahead = new Map<string, NodeJS.Timeout>()
  const closing = new AbortController()
  const queue: (() => Promise<void>)[] = []
  let active = 0

  function pump() {
    while (active < parallel && queue.length) {
      const work = queue.shift()
      if (!work) break
      active++
      void work().finally(() => {
        active--
        pump()
      })
    }
  }

  function schedule(context: HvmContext, vm: Guest, entry: Entry, early: boolean) {
    if (entry.job || (!early && now() < entry.next) || queue.length >= 128 || closing.signal.aborted) return
    const cancel = new AbortController()
    const cancelled = () => cancel.signal.aborted || closing.signal.aborted
    entry.cancel = cancel
    const { promise, resolve } = Promise.withResolvers<undefined>()
    entry.job = promise
    queue.push(async () => {
      try {
        if (cancelled()) return
        const signal = AbortSignal.any([closing.signal, cancel.signal, AbortSignal.timeout(timeoutMs)])
        const result = await probe(context, vm, signal).then(
          (stdout) => (signal.aborted ? null : parseDisks(stdout, vm.mounts)),
          () => null,
        )
        if (cancelled()) return
        const at = now()
        entry.next = at + interval
        for (const mount of vm.mounts) {
          const values = result?.get(mount)
          if (values) {
            entry.samples.set(mount, { at, values })
            entry.problems.delete(mount)
          } else entry.problems.set(mount, signal.aborted ? 'timeout' : result?.size ? 'mount_missing' : 'probe_failed')
        }
      } finally {
        entry.job = undefined
        entry.cancel = undefined
        resolve(undefined)
      }
    })
    pump()
  }

  function load(context: HvmContext, key: string, early: boolean) {
    const existing = loading.get(key)
    if (existing) return existing
    const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs)])
    const pending = list(context, signal, early)
      .then(inventory)
      .catch((err: unknown) => {
        if (signal.aborted) throw new HvmdError(504, 'WORKSPACES_TIMEOUT', 'Guest inventory timed out')
        if (err instanceof HvmdError) throw err
        throw invalid()
      })
      .finally(() => {
        loading.delete(key)
      })
    loading.set(key, pending)
    return pending
  }

  // The host's workspaces, each with its samples, and a probe started for every running one that is due. early: probed
  // before it is due, ahead of the next ask.
  async function update(context: HvmContext, key: string, early: boolean) {
    const vms = await load(context, key, early)
    const guests = entries.get(key) ?? new Map<string, Entry>()
    entries.set(key, guests)
    const ids = new Set(vms.map((vm) => vm.id))
    for (const [place, cache] of entries) {
      for (const [id, entry] of cache) {
        if ((place === key && !ids.has(id)) || now() - entry.lastSeen > 30 * interval) {
          entry.cancel?.abort()
          cache.delete(id)
        }
      }
      if (!cache.size && place !== key) entries.delete(place)
    }
    return vms.map((vm) => {
      let entry = guests.get(vm.id)
      const running = vm.state === 'running'
      if (!entry || entry.revision !== vm.revision || entry.running !== running) {
        entry?.cancel?.abort()
        entry = {
          samples: entry?.samples ?? new Map<string, { at: number; values: Values }>(),
          problems: new Map<string, string>(),
          running,
          next: 0,
          revision: vm.revision,
          lastSeen: now(),
        }
        for (const mount of vm.mounts) entry.problems.set(mount, 'pending')
        guests.set(vm.id, entry)
      }
      entry.lastSeen = now()
      if (running) schedule(context, vm, entry, early)
      return { vm, entry }
    })
  }

  // Clients ask about once a minute, just when a sample is due: each would wait for its probes. So an ask has the next
  // samples taken once, ahead of the ask after it, which then also gets ones well within their two minutes.
  function planAhead(context: HvmContext, key: string) {
    if (ahead.has(key) || closing.signal.aborted) return
    const timer = setTimeout(() => {
      ahead.delete(key)
      // A failure shows in the next report, which asks again.
      update(context, key, true).catch(() => undefined)
    }, aheadMs)
    timer.unref()
    ahead.set(key, timer)
  }

  return {
    close() {
      closing.abort()
      for (const timer of ahead.values()) clearTimeout(timer)
      ahead.clear()
    },
    async report(context: HvmContext): Promise<Report> {
      const key = hostKey(context)
      planAhead(context, key)
      const rows = await update(context, key, false)
      const timer = Promise.withResolvers<undefined>()
      const end = setTimeout(() => {
        timer.resolve(undefined)
      }, timeoutMs + 500)
      try {
        await Promise.race([Promise.all(rows.flatMap((row) => (row.entry.job ? [row.entry.job] : []))), timer.promise])
      } finally {
        clearTimeout(end)
      }
      const at = now()
      return {
        context: context.name,
        checkedAt: iso(at),
        warningPercent,
        workspaces: rows.map(({ vm, entry }) => {
          const disks = vm.mounts.map((mount) => disk(entry, mount, at))
          const high = disks.some(
            (d) => d.status === 'fresh' && d.usePercent !== null && d.usePercent >= warningPercent,
          )
          const warning = high || disks.every((d) => d.status === 'fresh') ? high : null
          return { id: vm.id, name: vm.name, state: vm.state, disks, warning }
        }),
      }
    },
  }
}
