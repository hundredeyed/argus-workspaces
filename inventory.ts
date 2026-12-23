// The lists of workspaces, one per host, kept for a minute and shared by everyone who asks: clients show the list and
// the disks of the same hosts, each about once a minute, and every list asked of a remote host starts an ssh.
//
// An ask also refreshes the list once, AHEAD_MS later, so that the next one, a minute after it, finds a list some
// twenty seconds old and waits for nothing. Once: a host nobody asks about is left alone.
import type { HvmContext } from './contexts.ts'
import { HvmdError } from './hvmd.ts'

export interface Listed {
  value: unknown // hvmd's answer
  at: number // when it was asked for: what the host changed since may not be in it
}

export interface Inventory {
  /** The host's list, not older than maxAgeMs (0: asked for now), and refreshed ahead of the next ask. */
  read(context: HvmContext, maxAgeMs?: number): Promise<Listed>
  /** The same, planning no refresh: for a caller that plans its own. */
  peek(context: HvmContext, maxAgeMs?: number): Promise<Listed>
  /** A change of some workspace starts: no list is kept until the function it returns says that it ended. */
  changing(): () => void
  close(): void
}

const KEPT_MS = 60_000
export const AHEAD_MS = 40_000
// Longer than the ten seconds the default sshOptions give a connect, whose own reason is the better one.
const TIMEOUT_MS = 15_000

/** One host as one key: a context pointed elsewhere under the same name is another host. */
export const hostKey = (context: HvmContext): string => JSON.stringify([context.name, context.ssh, context.socket])

export function inventory(
  list: (context: HvmContext, signal: AbortSignal) => Promise<unknown>,
  {
    now = Date.now,
    aheadMs = AHEAD_MS,
    timeoutMs = TIMEOUT_MS,
  }: { now?: () => number; aheadMs?: number; timeoutMs?: number } = {},
): Inventory {
  const kept = new Map<string, Listed>()
  const loading = new Map<string, Promise<Listed>>()
  const ahead = new Map<string, NodeJS.Timeout>()
  const closing = new AbortController()
  let changes = 0 // the changes running now
  let era = 0 // a list asked for in an earlier one may lack a change: it is answered, not kept

  const forget = () => {
    era += 1
    kept.clear()
    loading.clear()
  }

  const load = (context: HvmContext): Promise<Listed> => {
    const key = hostKey(context)
    const mine = era
    const at = now()
    const current = () => mine === era && changes === 0
    const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs)])
    const asked = list(context, signal)
      .then(
        (value) => {
          const listed = { value, at }
          // A slow answer does not replace that of a later ask.
          if (current() && (kept.get(key)?.at ?? at) <= at) kept.set(key, listed)
          return listed
        },
        (err: unknown) => {
          // The next asker hears it from the host, rather than a list from before.
          if (current()) kept.delete(key)
          if (!signal.aborted) throw err
          throw new HvmdError(504, 'WORKSPACES_TIMEOUT', `hvmd of context ${context.name} did not answer in time`)
        },
      )
      .finally(() => {
        if (loading.get(key) === asked) loading.delete(key)
      })
    if (changes === 0) loading.set(key, asked)
    return asked
  }

  const peek = (context: HvmContext, maxAgeMs = KEPT_MS): Promise<Listed> => {
    const time = now()
    for (const [key, { at }] of kept) if (time < at || time - at >= KEPT_MS) kept.delete(key)
    const key = hostKey(context)
    const listed = kept.get(key)
    if (listed !== undefined && time - listed.at < maxAgeMs) return Promise.resolve(listed)
    return (maxAgeMs > 0 ? loading.get(key) : undefined) ?? load(context)
  }

  return {
    peek,
    read(context, maxAgeMs) {
      const key = hostKey(context)
      if (!ahead.has(key) && !closing.signal.aborted) {
        const timer = setTimeout(() => {
          ahead.delete(key)
          // A failure is not kept: the next asker asks again, and is told.
          if (changes === 0) load(context).catch(() => undefined)
        }, aheadMs)
        timer.unref()
        ahead.set(key, timer)
      }
      return peek(context, maxAgeMs)
    },
    changing() {
      changes += 1
      forget()
      let ended = false
      return () => {
        if (ended) return
        ended = true
        changes -= 1
        forget()
      }
    },
    close() {
      closing.abort()
      for (const timer of ahead.values()) clearTimeout(timer)
      ahead.clear()
    },
  }
}
