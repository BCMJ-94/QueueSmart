import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase, migrate } from '../src/db.js'
import { createQueueService } from '../src/queueService.js'
import { createWaitTimeService, percentile } from '../src/waitTimeService.js'
import { backtestWaitEstimates } from '../src/waitTimeBacktest.js'

// Every test gets a fresh in-memory database with one service (15 minutes per person) and one queue.
// History is written straight into QueueEntry with explicit timestamps, so nothing depends on the clock.
const MINUTE = 60_000
const at = (iso) => new Date(iso)
const iso = (date) => date.toISOString()

function setup({ duration = 15, users = 200 } = {}) {
  const db = openDatabase(':memory:')
  db.prepare(`INSERT INTO Service (service_id, name, description, duration, priority, status)
    VALUES ('1', 'Clinic', 'test', ?, 'medium', 'open')`).run(duration)
  db.prepare("INSERT INTO Queue (service_id) VALUES ('1')").run()
  const addUser = db.prepare("INSERT INTO UserCredentials (user_id, email, password_salt, password_hash) VALUES (?, ?, 's', 'h')")
  for (let i = 0; i < users; i++) addUser.run(`u${i}`, `u${i}@example.com`)

  let nextUser = 0
  const addServed = db.prepare(`INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status, served_at, closed_at)
    VALUES (1, ?, 1, ?, 'served', ?, ?)`)

  // Adds one served entry. `joined` defaults to well before the previous serve, i.e. the queue was never empty.
  const serve = (servedAt, joined = new Date(servedAt.getTime() - 120 * MINUTE)) => {
    addServed.run(`u${nextUser++}`, iso(joined), iso(servedAt), iso(servedAt))
  }
  // `count` serves, `gap` minutes apart, starting at `start`
  const serveRun = (start, count, gap) => {
    for (let i = 0; i < count; i++) serve(new Date(start.getTime() + i * gap * MINUTE))
  }
  // Fixed offset so weekday/hour buckets do not depend on the machine's timezone
  return { db, serve, serveRun, waitTime: createWaitTimeService({ db, utcOffsetMinutes: 0 }) }
}

const ask = (waitTime, position, when, defaultMinutes = 15) =>
  waitTime.estimate({ queueId: 1, position, defaultMinutes, at: when })

// ---------- cold start and data quality ----------

test('with no history the estimate is exactly position x configured duration', () => {
  const { waitTime } = setup()
  assert.deepEqual(ask(waitTime, 3, at('2026-12-01T12:00:00Z')), {
    minutes: 45, low: null, high: null, basis: 'default', scope: 'configured', sampleSize: 0,
  })
})

test('too few samples keep the configured duration', () => {
  const { waitTime, serveRun } = setup()
  serveRun(at('2026-12-01T09:00:00Z'), 3, 8)             // only 2 gaps, below the minimum of 3
  const result = ask(waitTime, 2, at('2026-12-01T12:00:00Z'))
  assert.equal(result.basis, 'default')
  assert.equal(result.minutes, 30)
})

test('steady history pulls the estimate toward the real pace, blended with the configured duration', () => {
  const { waitTime, serveRun } = setup()
  serveRun(at('2026-12-01T09:00:00Z'), 11, 8)            // 10 gaps of 8 minutes
  const result = ask(waitTime, 3, at('2026-12-01T12:00:00Z'))

  // weight = 10 / (10 + 5); per person = 2/3 * 8 + 1/3 * 15 = 10.33; times 3 = 31
  assert.equal(result.basis, 'historical')
  assert.equal(result.sampleSize, 10)
  assert.equal(result.minutes, 31)
  assert.ok(result.minutes < 45, 'faster than the configured 15 minutes per person')
})

test('more history trusts the data more', () => {
  const { waitTime, serveRun } = setup()
  serveRun(at('2026-11-30T09:00:00Z'), 101, 8)           // 100 gaps (about 13 hours); weight = 100 / 105
  const result = ask(waitTime, 1, at('2026-12-01T12:00:00Z'))
  assert.equal(result.sampleSize, 100)
  assert.equal(result.minutes, 8)                        // 0.952 * 8 + 0.048 * 15 = 8.33
})

test('gaps where the queue was empty are not service time', () => {
  const { waitTime, serve } = setup()
  // Each person joins only after the previous one was served: the gaps are idle time
  let previous = at('2026-12-01T09:00:00Z')
  serve(previous)
  for (let i = 0; i < 8; i++) {
    const servedAt = new Date(previous.getTime() + 25 * MINUTE)
    serve(servedAt, new Date(previous.getTime() + 20 * MINUTE))
    previous = servedAt
  }
  const result = ask(waitTime, 2, at('2026-12-01T12:00:00Z'))
  assert.equal(result.basis, 'default')
  assert.equal(result.minutes, 30)
})

test('very long and very short gaps are ignored', () => {
  const { waitTime, serveRun, serve } = setup()
  serveRun(at('2026-12-01T09:00:00Z'), 7, 8)             // 6 good gaps ending 09:48
  serve(at('2026-12-01T11:00:00Z'))                      // 72 minute gap: more than 3 x 15, administrator was away
  serve(at('2026-12-01T11:00:03Z'))                      // 3 seconds: a double click
  const result = ask(waitTime, 1, at('2026-12-01T12:00:00Z'))
  assert.equal(result.sampleSize, 6)
})

test('serves in the future or outside the window are ignored', () => {
  const { waitTime, serveRun } = setup()
  serveRun(at('2026-10-01T09:00:00Z'), 11, 8)            // two months before "now"
  serveRun(at('2026-12-02T09:00:00Z'), 11, 8)            // after "now"
  assert.equal(ask(waitTime, 1, at('2026-12-01T12:00:00Z')).basis, 'default')
})

test('the range brackets the estimate and widens with position', () => {
  const { waitTime, serve } = setup()
  let when = at('2026-12-01T09:00:00Z')
  serve(when)
  for (const gap of [4, 6, 8, 10, 12, 6, 8, 10, 14, 8, 9, 7]) {
    when = new Date(when.getTime() + gap * MINUTE)
    serve(when)
  }
  const first = ask(waitTime, 1, at('2026-12-01T12:00:00Z'))
  const fourth = ask(waitTime, 4, at('2026-12-01T12:00:00Z'))

  assert.ok(first.low <= first.minutes && first.minutes <= first.high)
  assert.ok(first.low < first.high, 'mixed gaps give a real range')
  assert.ok(fourth.high - fourth.low > first.high - first.low)
  assert.ok(fourth.high - fourth.low < 4 * (first.high - first.low), 'sqrt widening, not linear')
})

test('invalid input falls back to the configured duration', () => {
  const { waitTime } = setup()
  assert.equal(waitTime.estimate({ queueId: 1, position: 0, defaultMinutes: 15 }).basis, 'default')
  assert.equal(waitTime.estimate({ queueId: undefined, position: 2, defaultMinutes: 15 }).minutes, 30)
})

test('percentile interpolates between values', () => {
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2.5)
  assert.equal(percentile([5], 0.25), 5)
  assert.equal(percentile([], 0.5), undefined)
})

// ---------- time-of-day buckets ----------

test('the same weekday and hour is used when it has enough samples, otherwise the whole service', () => {
  const { waitTime, serveRun } = setup()
  // Wednesdays 15:00-15:40: fast (10 min). 4 Wednesdays x 4 gaps = 16 samples.
  for (const day of ['2026-11-11', '2026-11-18', '2026-11-25', '2026-12-02']) serveRun(at(`${day}T15:00:00Z`), 5, 10)
  // Thursdays 10:00-11:40: slow (20 min). 4 Thursdays x 5 gaps = 20 samples.
  for (const day of ['2026-11-12', '2026-11-19', '2026-11-26', '2026-12-03']) serveRun(at(`${day}T10:00:00Z`), 6, 20)

  const wednesday = ask(waitTime, 1, at('2026-12-09T15:45:00Z'))
  assert.equal(wednesday.scope, 'time-of-day')
  assert.equal(wednesday.sampleSize, 16)
  assert.equal(wednesday.minutes, 11)                    // 16/21 * 10 + 5/21 * 15

  const friday = ask(waitTime, 1, at('2026-12-04T15:45:00Z'))
  assert.equal(friday.scope, 'service')
  assert.equal(friday.sampleSize, 36)
  assert.equal(friday.minutes, 19)                       // 36/41 * 20 + 5/41 * 15
})

// ---------- queueService integration ----------

function queueWith(estimateWait) {
  const { db } = setup({ users: 3 })
  const queue = createQueueService({
    db,
    getService: (id) => (String(id) === '1' ? { id: 1, name: 'Clinic', duration: 15, open: true } : undefined),
    recordHistory: () => {},
    getUserEmail: () => 'x@example.com',
    estimateWait,
  })
  return { db, queue }
}

test('without an estimator the response keeps its original shape', () => {
  const { queue } = queueWith(undefined)
  assert.deepEqual(queue.join('u0', 1).entry, {
    serviceId: 1, serviceName: 'Clinic', position: 1, estimatedWaitMinutes: 15, status: 'almost-ready',
  })
})

test('an estimator supplies the minutes, range, basis and sample size', () => {
  const calls = []
  const { queue } = queueWith((args) => {
    calls.push(args)
    return { minutes: 9, low: 6, high: 12, basis: 'historical', sampleSize: 40 }
  })
  const { entry } = queue.join('u0', 1)

  assert.equal(entry.estimatedWaitMinutes, 9)
  assert.deepEqual(entry.estimateRange, [6, 12])
  assert.equal(entry.estimateBasis, 'historical')
  assert.equal(entry.sampleSize, 40)
  assert.deepEqual(calls.at(-1), { queueId: 1, position: 1, defaultMinutes: 15 })
})

test('a default-basis estimate reports no range', () => {
  const { queue } = queueWith(() => ({ minutes: 30, low: null, high: null, basis: 'default', sampleSize: 0 }))
  queue.join('u0', 1)
  const { entry } = queue.join('u1', 1)
  assert.equal(entry.estimateRange, null)
  assert.equal(entry.estimateBasis, 'default')
})

test('a failing estimator never breaks the queue', () => {
  const originalError = console.error
  console.error = () => {}
  try {
    const { queue } = queueWith(() => { throw new Error('boom') })
    queue.join('u0', 1)
    const { entry } = queue.join('u1', 1)
    assert.equal(entry.estimatedWaitMinutes, 30)
    assert.equal(entry.estimateBasis, 'default')
  } finally {
    console.error = originalError
  }
})

// ---------- timestamps ----------

test('serving stamps served_at and closed_at; leaving stamps only closed_at', () => {
  const { db, queue } = queueWith(undefined)
  queue.join('u0', 1)
  queue.join('u1', 1)
  queue.serveNext(1)
  queue.leave('u1')

  const row = (user) => db.prepare('SELECT status, served_at, closed_at FROM QueueEntry WHERE user_id = ?').get(user)
  const served = row('u0')
  assert.equal(served.status, 'served')
  assert.match(served.served_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
  assert.equal(served.closed_at, served.served_at)

  const left = row('u1')
  assert.equal(left.status, 'canceled')
  assert.equal(left.served_at, null)
  assert.match(left.closed_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)
})

// ---------- migration ----------

test('migrate adds the columns to an older database and backfills served entries from History', () => {
  const { db } = setup({ users: 2 })
  db.exec('DROP INDEX QueueEntry_served_idx; ALTER TABLE QueueEntry DROP COLUMN served_at; ALTER TABLE QueueEntry DROP COLUMN closed_at')
  db.prepare("INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status) VALUES (1, 'u0', 1, '2026-12-01T09:00:00.000Z', 'served')").run()
  db.prepare("INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status) VALUES (1, 'u1', 1, '2026-12-01T09:05:00.000Z', 'canceled')").run()
  db.prepare("INSERT INTO History (user_id, service_id, service_name, outcome, occurred_at) VALUES ('u0', '1', 'Clinic', 'Served', '2026-12-01T09:12:00.000Z')").run()

  migrate(db)
  migrate(db)                                            // safe to run again

  const rows = db.prepare('SELECT user_id, served_at, closed_at FROM QueueEntry ORDER BY user_id').all()
  assert.equal(rows[0].served_at, '2026-12-01T09:12:00.000Z')
  assert.equal(rows[0].closed_at, '2026-12-01T09:12:00.000Z')
  assert.equal(rows[1].served_at, null)
  assert.equal(rows[1].closed_at, null)
})

test('opening a database file created without the new columns upgrades it', () => {
  const legacy = new DatabaseSync(':memory:')
  legacy.exec(`
    CREATE TABLE Queue (queue_id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT 'x');
    CREATE TABLE QueueEntry (entry_id INTEGER PRIMARY KEY AUTOINCREMENT, queue_id INTEGER NOT NULL,
      user_id TEXT NOT NULL, position INTEGER NOT NULL, join_time TEXT NOT NULL DEFAULT 'x',
      status TEXT NOT NULL DEFAULT 'waiting');
    CREATE TABLE History (history_id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, service_id TEXT,
      service_name TEXT, outcome TEXT, occurred_at TEXT);`)
  migrate(legacy)
  const names = legacy.prepare('PRAGMA table_info(QueueEntry)').all().map((column) => column.name)
  assert.ok(names.includes('served_at') && names.includes('closed_at'))
})

// ---------- backtest ----------

test('backtest shows history-based estimates beating the configured duration when the real pace is faster', () => {
  const { db } = setup({ duration: 15 })
  const addEntry = db.prepare(`INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status, served_at, closed_at)
    VALUES (1, ?, 1, ?, 'served', ?, ?)`)

  // Three busy mornings. People arrive every 4 minutes and the administrator serves one every
  // 8 minutes, so the line is never empty and a person at position n really waits about 8n minutes.
  let user = 0
  for (const day of ['2026-11-20', '2026-11-21', '2026-11-22']) {
    const open = at(`${day}T09:00:00Z`).getTime()
    for (let k = 0; k < 40; k++) {
      const joined = iso(new Date(open + 4 * k * MINUTE))
      const servedAt = iso(new Date(open + 8 * (k + 1) * MINUTE))
      addEntry.run(`u${user++}`, joined, servedAt, servedAt)
    }
  }

  const { overall, perService } = backtestWaitEstimates(db)
  assert.equal(overall.visits, 120)
  assert.ok(overall.estimatedFromHistory > 60, `history used for ${overall.estimatedFromHistory} visits`)
  assert.ok(overall.historicalMae < overall.staticMae,
    `historical ${overall.historicalMae} should beat static ${overall.staticMae}`)
  assert.ok(overall.improvementPercent > 30, `improvement was ${overall.improvementPercent}%`)
  assert.equal(perService[0].service, 'Clinic')
})
