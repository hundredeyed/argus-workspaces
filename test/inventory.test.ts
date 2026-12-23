import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { monitor } from '../disks.ts'
import { HvmdError } from '../hvmd.ts'
import { inventory } from '../inventory.ts'

const context = { name: 'box', current: true, ssh: 'ssh://box', user: null, socket: '/fake' }

// An inventory whose host answers how many times it was asked, by a clock the test moves; no refresh ahead unless asked.
function counted(aheadMs = 1_000_000) {
  const clock = { time: 1_000_000 }
  const host = { asked: 0, fail: false, wait: Promise.resolve() }
  const lists = inventory(
    async () => {
      host.asked += 1
      const { asked } = host
      await host.wait
      if (host.fail) throw new HvmdError(503, 'WORKSPACES_UNAVAILABLE', 'refused')
      return asked
    },
    { now: () => clock.time, aheadMs },
  )
  return { clock, host, lists }
}

test('a list is kept for a minute, shared by the askers meanwhile, and per host', async () => {
  const { clock, host, lists } = counted()
  const both = await Promise.all([lists.read(context), lists.read(context)])
  assert.deepEqual(
    both.map((l) => l.value),
    [1, 1],
  )
  clock.time += 59_999
  assert.deepEqual(await lists.read(context), { value: 1, at: 1_000_000 })
  assert.equal((await lists.read({ ...context, ssh: 'ssh://other' })).value, 2, 'another host is another list')
  clock.time += 1
  assert.equal((await lists.read(context)).value, 3)
  clock.time -= 3_600_000
  assert.equal((await lists.read(context)).value, 4, 'a clock set back does not keep a list for longer')
  assert.equal((await lists.read(context, 0)).value, 5, 'asked for one from now')
  assert.equal(host.asked, 5)
  lists.close()
})

test('a change drops what is kept, and a list asked for before it ended is not kept', async () => {
  const { host, lists } = counted()
  await lists.read(context)
  const done = lists.changing()
  assert.equal((await lists.read(context)).value, 2)
  assert.equal((await lists.read(context)).value, 3, 'nothing is kept while it runs')
  const gate = Promise.withResolvers<undefined>()
  host.wait = gate.promise.then(() => undefined)
  const during = lists.read(context)
  done()
  done()
  const after = lists.read(context)
  gate.resolve(undefined)
  assert.deepEqual([(await during).value, (await after).value], [4, 5], 'the one after does not join the one before')
  assert.equal((await lists.read(context)).value, 5)
  lists.close()
})

test('one ask refreshes the list once ahead of the next; a failure then is told to the next asker', async () => {
  const { host, lists } = counted(20)
  await lists.read(context)
  await lists.read(context)
  await delay(120)
  assert.equal(host.asked, 2, 'once, and nothing more while nobody asks')
  assert.equal((await lists.read(context)).value, 2)
  host.fail = true
  await delay(120)
  assert.equal(host.asked, 3)
  await assert.rejects(lists.read(context), (e: unknown) => e instanceof HvmdError && e.statusCode === 503)
  lists.close()
  const { asked } = host
  await delay(60)
  assert.equal(host.asked, asked, 'closed: no refresh')
})

const timedOut = (e: unknown) => e instanceof HvmdError && e.statusCode === 504 && e.code === 'WORKSPACES_TIMEOUT'

test('a slow answer does not replace that of a later ask', async () => {
  const { clock, host, lists } = counted()
  const gate = Promise.withResolvers<undefined>()
  host.wait = gate.promise.then(() => undefined)
  const slow = lists.read(context)
  host.wait = Promise.resolve()
  clock.time += 1000
  assert.equal((await lists.read(context, 0)).value, 2)
  gate.resolve(undefined)
  assert.equal((await slow).value, 1)
  assert.equal((await lists.read(context)).value, 2)
  lists.close()
})

test('a host that never answers is given up, and so asked again', async () => {
  let asked = 0
  const lists = inventory(
    async (_context, signal) => {
      asked += 1
      await delay(5000, undefined, { signal })
    },
    { timeoutMs: 20 },
  )
  await assert.rejects(lists.read(context), timedOut)
  await assert.rejects(lists.read(context), timedOut)
  assert.equal(asked, 2)
  lists.close()
})

test('a disk report is sampled once ahead of the next, which then waits for no probe', async () => {
  let time = 1_000_000
  let probes = 0
  const aheads: boolean[] = []
  const m = monitor(
    async (_context, _signal, ahead) => {
      aheads.push(ahead)
      return [{ id: 'a', name: 'a', state: 'running' }]
    },
    async () => {
      probes += 1
      return `/dev/vda 100 ${String(probes)} 90 1% /`
    },
    () => time,
    4000,
    20,
  )
  await m.report(context)
  time += 40_000
  await delay(120)
  assert.equal(probes, 2, 'once, and nothing more while nobody asks')
  time += 20_300
  const report = await m.report(context)
  assert.equal(probes, 2)
  const [disk] = report.workspaces[0]?.disks ?? []
  assert.equal(disk?.usedBytes, 2048)
  assert.equal(disk.measuredAt, new Date(1_040_000).toISOString())
  assert.equal(disk.status, 'fresh')
  assert.deepEqual(aheads, [false, true, false])
  m.close()
})
