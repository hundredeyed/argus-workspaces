import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { monitor, parseDisks } from '../disks.ts'
import { HvmdError } from '../hvmd.ts'

const context = { name: 'default', current: true, ssh: null, user: null, socket: '/fake' }
const guest = (id: string, state = 'running', data_mount = '') => ({ id, name: 'vm-' + id, state, data_mount })
const root = '/dev/vda 10000 7980 1520 84% /'
const high = '/dev/vdb 10000 8075 1425 85% /data'
const full = '/dev/root 10218772 10140252 0 100% /'
const start = Date.UTC(2026, 11, 22)

test('df KiB, reserve, 84%, exact 85%, fractional round-up and full filesystem', () => {
  const rows = parseDisks([root, high, '/dev/vdc 10000 7981 1519 85% /with space'].join('\n'), [
    '/',
    '/data',
    '/with space',
  ])
  assert.deepEqual(rows.get('/'), { totalBytes: 10240000, usedBytes: 8171520, availableBytes: 1556480, usePercent: 84 })
  assert.equal(rows.get('/data')?.usePercent, 85)
  assert.equal(rows.get('/with space')?.usePercent, 85)
  assert.equal(parseDisks(full, ['/']).get('/')?.usePercent, 100)
  assert.equal(parseDisks('/dev/vda 10 0 10 0% /', ['/']).get('/')?.usePercent, 0)
  for (const line of [
    'bad',
    '/dev/null 10 9 2 82% /',
    'dev 0 0 0 0% /',
    '/dev/vda 9007199254740991 1 1 50% /',
    'dev 100 1 99 1% /other',
  ]) {
    assert.equal(parseDisks(line, ['/']).size, 0)
  }
})

test('multi-VM inventory: optional data, missing mount, per-guest error and stopped or suspended guests', async () => {
  const vms = [
    guest('a'),
    guest('b', 'running', '/data'),
    guest('c', 'running', '/data'),
    guest('d', 'stopped'),
    guest('e', 'suspended'),
    guest('f'),
    guest('g', 'running', '/data'),
  ]
  const calls: string[] = []
  const m = monitor(
    async () => vms,
    async (_, vm) => {
      calls.push(vm.id)
      if (vm.id === 'b') return [root, high].join('\n')
      if (vm.id === 'c') return [root, root].join('\n')
      if (vm.id === 'f') throw new Error('confidential')
      if (vm.id === 'g') return full
      return root
    },
    () => start,
  )
  const report = await m.report(context)
  assert.equal(report.checkedAt, new Date(start).toISOString())
  assert.deepEqual(calls.toSorted(), ['a', 'b', 'c', 'f', 'g'])
  assert.deepEqual(
    report.workspaces.map((x) => x.warning),
    [false, true, null, null, null, null, true],
  )
  const [, b, c, d, , f] = report.workspaces
  assert.equal(b?.disks[1]?.usePercent, 85)
  assert.equal(c?.disks[1]?.reason, 'mount_missing')
  assert.equal(c.disks[1].usedBytes, null)
  assert.deepEqual(d?.disks[0], {
    mount: '/',
    totalBytes: null,
    usedBytes: null,
    availableBytes: null,
    usePercent: null,
    measuredAt: null,
    status: 'unavailable',
    reason: 'not_running',
  })
  assert.equal(f?.disks[0]?.reason, 'probe_failed')
  assert.ok(!JSON.stringify(report).includes('confidential'))
  m.close()
})

test('one-minute throttle, stale history, failure cooldown, restart and same-name replacement', async () => {
  let time = start,
    calls = 0
  let vm = guest('a', 'running', '/data')
  const m = monitor(
    async () => [vm],
    async () => {
      calls++
      if (calls === 2) return root
      if (calls === 3) throw new Error('offline')
      return [root, high].join('\n')
    },
    () => time,
  )
  const row = async () => (await m.report(context)).workspaces[0]
  const first = await row()
  assert.equal(first?.warning, true)
  time += 59999
  assert.deepEqual(await row(), first)
  assert.equal(calls, 1)
  time++
  const failed = await row()
  assert.equal(failed?.disks[1]?.status, 'stale')
  assert.equal(failed.disks[1].measuredAt, first.disks[1]?.measuredAt)
  assert.equal(failed.disks[0]?.status, 'fresh')
  assert.equal(failed.warning, null)
  await row()
  assert.equal(calls, 2)
  time += 60000
  assert.equal((await row())?.disks[0]?.reason, 'probe_failed')
  vm = { ...vm, state: 'stopping' }
  assert.equal((await row())?.disks[1]?.reason, 'not_running')
  vm = { ...vm, state: 'running' }
  assert.equal((await row())?.warning, true)
  vm = { ...vm, id: 'b', state: 'stopped' }
  assert.equal((await row())?.disks[0]?.measuredAt, null)
  assert.equal(calls, 4)
  m.close()
})

test('concurrent clients share work, cap probes across contexts and separate retargeted hosts', async () => {
  let active = 0,
    peak = 0,
    calls = 0
  const vms = Array.from({ length: 6 }, (_, i) => guest(String(i)))
  const m = monitor(
    async () => vms,
    async (c) => {
      calls++
      peak = Math.max(peak, ++active)
      await delay(4)
      active--
      return c.ssh ? full : root
    },
  )
  const remote = { ...context, ssh: 'ssh://box' }
  const [a, b, c] = await Promise.all([m.report(context), m.report(context), m.report(remote)])
  assert.equal(calls, 12)
  assert.equal(peak, 3)
  assert.deepEqual(a.workspaces, b.workspaces)
  assert.equal(a.workspaces[0]?.warning, false)
  assert.equal(c.workspaces[0]?.warning, true)
  m.close()
})

const hang = async (signal: AbortSignal) => {
  await delay(1000, undefined, { signal })
  return root
}
test('a guest timeout invalidates the last warning and preserves the sample, inventory errors are bounded', async () => {
  let time = start
  const m = monitor(
    async () => [guest('a')],
    async (_ctx, _vm, s) => (time === start ? full : hang(s)),
    () => time,
    20,
  )
  assert.equal((await m.report(context)).workspaces[0]?.warning, true)
  time += 60000
  const timed = (await m.report(context)).workspaces[0]
  assert.equal(timed?.warning, null)
  assert.equal(timed.disks[0]?.usePercent, 100)
  assert.equal(timed.disks[0].status, 'stale')
  assert.equal(timed.disks[0].reason, 'timeout')
  m.close()
  const offline = monitor(
    async (_, s) => hang(s),
    async () => root,
    Date.now,
    20,
  )
  await assert.rejects(offline.report(context), (e: unknown) => e instanceof HvmdError && e.statusCode === 504)
  offline.close()
})
