import assert from 'node:assert/strict'
import test from 'node:test'
import { openDatabase } from '../src/db.js'
import { createQueueService } from '../src/queueService.js'
import { DEFAULTS, createWaitTimeService, parseUtcOffsetMinutes } from '../src/waitTimeService.js'
import { backtestWaitEstimates } from '../src/waitTimeBacktest.js'

// Edge cases and options for the wait-time feature. The main behavior is in waitTimeService.test.js.
const MINUTE = 60_000
const at = (iso) => new Date(iso)
const iso = (date) => date.toISOString()

function setup({ duration = 15, users = 120, options = {} } = {}) {
  const db = openDatabase(':memory:')
  db.prepare(`INSERT INTO Service (service_id, name, description, duration, priority, status)
    VALUES ('1', 'Clinic', 'test', ?, 'medium', 'open')`).run(duration)
  db.prepare("INSERT INTO Queue (service_id) VALUES ('1')").run()
  const addUser = db.prepare("INSERT INTO UserCredentials (user_id, email, password_salt, password_hash) VALUES (?, ?, 's', 'h')")
  for (let i = 0; i < users; i++) addUser.run(`u${i}`, `u${i}@example.com`)

  let nextUser = 0
  const addEntry = db.prepare(`INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status, served_at, closed_at)
    VALUES (1, ?, 1, ?, ?, ?, ?)`)
  const serve = (servedAt, joined = new Date(servedAt.getTime() - 120 * MINUTE)) =>
    addEntry.run(`u${nextUser++}`, iso(joined), 'served', iso(servedAt), iso(servedAt))
  const serveRun = (start, count, gap) => {
    for (let i = 0; i < count; i++) serve(new Date(start.getTime() + i * gap * MINUTE))
  }
  const addCanceled = (joined, closed) =>
    addEntry.run(`u${nextUser++}`, iso(joined), 'canceled', null, closed ? iso(closed) : null)

  return { db, serve, serveRun, addCanceled, waitTime: createWaitTimeService({ db, utcOffsetMinutes: 0, ...options }) }
}

const ask = (waitTime, position, when, defaultMinutes = 15) =>
  waitTime.estimate({ queueId: 1, position, defaultMinutes, at: when })

// ---------- parseUtcOffsetMinutes ----------

test('parseUtcOffsetMinutes treats unset and blank as "use the server time zone"', () => {
  for (const value of [undefined, null, '', '   ']) assert.equal(parseUtcOffsetMinutes(value), undefined)
})

test('parseUtcOffsetMinutes accepts whole minutes within a day either side of UTC', () => {
  assert.equal(parseUtcOffsetMinutes('-360'), -360)
  assert.equal(parseUtcOffsetMinutes('0'), 0)
  assert.equal(parseUtcOffsetMinutes('330'), 330)
  assert.equal(parseUtcOffsetMinutes('840'), 840)
  assert.equal(parseUtcOffsetMinutes('-840'), -840)
})

test('parseUtcOffsetMinutes rejects anything else so a typo stops the server', () => {
  for (const value of ['abc', '1.5', '841', '-841', 'NaN', '6h']) {
    assert.throws(() => parseUtcOffsetMinutes(value), /WAIT_ESTIMATE_UTC_OFFSET_MINUTES/, `value ${value}`)
  }
})

// ---------- configuration ----------

test('the default settings are frozen and match the documented values', () => {
  assert.ok(Object.isFrozen(DEFAULTS))
  assert.equal(DEFAULTS.windowDays, 30)
  assert.equal(DEFAULTS.minSamples, 3)
  assert.equal(DEFAULTS.minBucketSamples, 8)
})

test('creating the estimator without a database is an error', () => {
  assert.throws(() => createWaitTimeService({}), TypeError)
  assert.throws(() => createWaitTimeService(), TypeError)
})

test('windowDays limits how far back history is read', () => {
  const dec1 = at('2026-12-01T12:00:00Z')
  const wide = setup()                                                   // default 30 days
  const narrow = setup({ options: { windowDays: 1 } })
  for (const { serveRun } of [wide, narrow]) {
    serveRun(at('2026-11-29T09:00:00Z'), 11, 8)                          // two days before "now"
  }
  assert.equal(ask(wide.waitTime, 1, dec1).basis, 'historical')
  assert.equal(ask(narrow.waitTime, 1, dec1).basis, 'default')
})

test('maxSamples keeps only the most recent gaps', () => {
  const { waitTime, serve } = setup({ options: { maxSamples: 5 } })
  let when = at('2026-12-01T06:00:00Z')
  serve(when)
  for (let i = 0; i < 20; i++) { when = new Date(when.getTime() + 8 * MINUTE); serve(when) }    // older: 8 min gaps
  for (let i = 0; i < 7; i++) { when = new Date(when.getTime() + 12 * MINUTE); serve(when) }    // recent: 12 min gaps

  const result = ask(waitTime, 1, at('2026-12-01T12:00:00Z'))
  assert.equal(result.sampleSize, 5)
  assert.equal(result.minutes, 14)               // 5/10 * 12 + 5/10 * 15 = 13.5, rounded
})

test('priorWeight and minSamples can be tuned', () => {
  const cautious = setup({ options: { priorWeight: 90 } })
  const eager = setup({ options: { priorWeight: 0 } })
  const strict = setup({ options: { minSamples: 20 } })
  for (const { serveRun } of [cautious, eager, strict]) serveRun(at('2026-12-01T09:00:00Z'), 11, 8)
  const noon = at('2026-12-01T12:00:00Z')

  assert.equal(ask(eager.waitTime, 1, noon).minutes, 8)         // only the data
  assert.equal(ask(cautious.waitTime, 1, noon).minutes, 14)     // 10/100 * 8 + 90/100 * 15 = 14.3
  assert.equal(ask(strict.waitTime, 1, noon).basis, 'default')  // 10 samples < 20 required
})

// ---------- time zone buckets ----------

test('utcOffsetMinutes decides which hour each serve belongs to', () => {
  // Wednesdays 15:20-16:00 UTC, 10 minutes apart. The gaps end at 15:30, 15:40, 15:50 and 16:00 UTC.
  const days = ['2026-11-11', '2026-11-18', '2026-11-25', '2026-12-02']
  const build = (utcOffsetMinutes) => {
    const env = setup({ options: { utcOffsetMinutes } })
    for (const day of days) env.serveRun(at(`${day}T15:20:00Z`), 5, 10)
    return env
  }
  const query = at('2026-12-09T15:45:00Z')

  // Offset 0: three gaps per day end in hour 15 (12 samples); the 16:00 gap belongs to another hour
  const plain = ask(build(0).waitTime, 1, query)
  assert.equal(plain.scope, 'time-of-day')
  assert.equal(plain.sampleSize, 12)

  // Offset +40: every gap ends in hour 16 local time, and so does the query (16:25)
  const shifted = ask(build(40).waitTime, 1, query)
  assert.equal(shifted.scope, 'time-of-day')
  assert.equal(shifted.sampleSize, 16)
})

test('without an offset the server time zone is used and the estimate still works', () => {
  const env = setup({ options: { utcOffsetMinutes: undefined } })
  env.serveRun(at('2026-12-01T09:00:00Z'), 11, 8)
  const result = ask(env.waitTime, 2, at('2026-12-01T12:00:00Z'))
  assert.equal(result.basis, 'historical')
  assert.equal(result.minutes, 21)               // 2 * (2/3 * 8 + 1/3 * 15) = 20.67
})

// ---------- estimator results ----------

test('the low end never exceeds the estimate, the high end is never below it, and low is at least 1 minute', () => {
  const { waitTime, serve } = setup()
  let when = at('2026-12-01T09:00:00Z')
  serve(when)
  for (const gap of [1, 1, 1, 1, 1, 1, 30, 30, 30, 30]) { when = new Date(when.getTime() + gap * MINUTE); serve(when) }
  for (const position of [1, 2, 5, 12]) {
    const result = ask(waitTime, position, at('2026-12-01T12:00:00Z'))
    assert.ok(result.low >= 1, `low ${result.low}`)
    assert.ok(result.low <= result.minutes && result.minutes <= result.high, JSON.stringify(result))
  }
})

test('identical gaps give a range of zero width', () => {
  const { waitTime, serveRun } = setup()
  serveRun(at('2026-12-01T09:00:00Z'), 11, 8)
  const result = ask(waitTime, 1, at('2026-12-01T12:00:00Z'))
  assert.equal(result.low, result.high)
  assert.equal(result.low, result.minutes)
})

test('a longer line never gets a shorter estimate', () => {
  const { waitTime, serveRun } = setup()
  serveRun(at('2026-12-01T09:00:00Z'), 11, 8)
  const minutes = [1, 2, 3, 4, 5].map((position) => ask(waitTime, position, at('2026-12-01T12:00:00Z')).minutes)
  assert.deepEqual([...minutes].sort((a, b) => a - b), minutes)
})

test('history is read per queue, not across services', () => {
  const { db, waitTime, serveRun } = setup()
  db.prepare(`INSERT INTO Service (service_id, name, description, duration, priority, status)
    VALUES ('2', 'Other', 'test', 15, 'medium', 'open')`).run()
  db.prepare("INSERT INTO Queue (service_id) VALUES ('2')").run()
  serveRun(at('2026-12-01T09:00:00Z'), 11, 8)                            // all in queue 1
  assert.equal(waitTime.estimate({ queueId: 2, position: 1, defaultMinutes: 15, at: at('2026-12-01T12:00:00Z') }).basis, 'default')
})

test('waiting and canceled entries are never used as service-time samples', () => {
  const { db, waitTime, serveRun } = setup()
  serveRun(at('2026-12-01T09:00:00Z'), 2, 8)                              // 1 real gap
  for (let i = 0; i < 20; i++) {
    db.prepare("INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status, closed_at) VALUES (1, ?, 1, ?, 'canceled', ?)")
      .run(`u${100 + i}`, '2026-12-01T08:00:00.000Z', `2026-12-01T09:${String(10 + i).padStart(2, '0')}:00.000Z`)
  }
  assert.equal(ask(waitTime, 1, at('2026-12-01T12:00:00Z')).basis, 'default')
})

// ---------- queueService timestamps ----------

test('an administrator removing someone stamps closed_at but not served_at', () => {
  const { db } = setup({ users: 3 })
  const queue = createQueueService({
    db,
    getService: () => ({ id: 1, name: 'Clinic', duration: 15, open: true }),
    recordHistory: () => {},
    getUserEmail: () => 'x@example.com',
  })
  queue.join('u0', 1)
  queue.join('u1', 1)
  const [first] = queue.list(1)
  queue.remove(1, first.entryId)

  const row = db.prepare('SELECT status, served_at, closed_at FROM QueueEntry WHERE entry_id = ?').get(first.entryId)
  assert.equal(row.status, 'canceled')
  assert.equal(row.served_at, null)
  assert.ok(row.closed_at)
})

test('people still waiting have neither served_at nor closed_at', () => {
  const { db } = setup({ users: 2 })
  const queue = createQueueService({
    db,
    getService: () => ({ id: 1, name: 'Clinic', duration: 15, open: true }),
    recordHistory: () => {},
    getUserEmail: () => 'x@example.com',
  })
  queue.join('u0', 1)
  const row = db.prepare("SELECT served_at, closed_at FROM QueueEntry WHERE user_id = 'u0'").get()
  assert.deepEqual({ ...row }, { served_at: null, closed_at: null })
})

test('moving people in the line does not touch their timestamps', () => {
  const { db } = setup({ users: 3 })
  const queue = createQueueService({
    db,
    getService: () => ({ id: 1, name: 'Clinic', duration: 15, open: true }),
    recordHistory: () => {},
    getUserEmail: () => 'x@example.com',
  })
  queue.join('u0', 1)
  queue.join('u1', 1)
  const [, second] = queue.list(1)
  queue.move(1, second.entryId, 'up')
  const rows = db.prepare('SELECT served_at, closed_at FROM QueueEntry').all()
  assert.ok(rows.every((row) => row.served_at === null && row.closed_at === null))
})

// ---------- schema ----------

test('a fresh database has the new columns and the lookup index', () => {
  const db = openDatabase(':memory:')
  const columns = db.prepare('PRAGMA table_info(QueueEntry)').all().map((column) => column.name)
  assert.ok(columns.includes('served_at'))
  assert.ok(columns.includes('closed_at'))
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name)
  assert.ok(indexes.includes('QueueEntry_served_idx'))
})

// ---------- backtest ----------

test('backtest of an empty database reports no visits and no averages', () => {
  const db = openDatabase(':memory:')
  const result = backtestWaitEstimates(db)
  assert.deepEqual(result.perService, [])
  assert.equal(result.overall.visits, 0)
  assert.equal(result.overall.staticMae, null)
  assert.equal(result.overall.historicalMae, null)
  assert.equal(result.overall.improvementPercent, null)
})

test('backtest without enough history matches the old estimate and reports no improvement', () => {
  const { db, serve } = setup()
  serve(at('2026-12-01T09:00:00Z'))
  serve(at('2026-12-01T09:20:00Z'))
  const { overall } = backtestWaitEstimates(db)
  assert.equal(overall.visits, 2)
  assert.equal(overall.estimatedFromHistory, 0)
  assert.equal(overall.staticMae, overall.historicalMae)
  assert.equal(overall.improvementPercent, null)
})

test('backtest counts people who left later as being ahead, and skips those it cannot place', () => {
  const run = (withCloseTime) => {
    const { db, serve, addCanceled } = setup()
    addCanceled(at('2026-12-01T09:00:00Z'), withCloseTime ? at('2026-12-01T09:30:00Z') : null)
    // Joined 09:10, served 09:40: waited 30 minutes. With one person ahead that is exactly 2 x 15.
    serve(at('2026-12-01T09:40:00Z'), at('2026-12-01T09:10:00Z'))
    return backtestWaitEstimates(db).overall.staticMae
  }
  assert.equal(run(true), 0)         // canceled person (closed 09:30) was ahead, so position 2, error 0
  assert.equal(run(false), 15)       // unknown leave time: not counted, position 1, error |15 - 30|
})

test('backtest only uses history from before each visit', () => {
  const { db, serveRun } = setup()
  // Eleven quick serves. The first few visits have nothing earlier to learn from.
  serveRun(at('2026-12-01T09:00:00Z'), 11, 8)
  const { overall } = backtestWaitEstimates(db)
  assert.equal(overall.visits, 11)
  assert.ok(overall.estimatedFromHistory < overall.visits, 'early visits cannot use later history')
})

test('backtest reports each service separately, ordered by name', () => {
  const { db, serveRun } = setup()
  db.prepare(`INSERT INTO Service (service_id, name, description, duration, priority, status)
    VALUES ('2', 'Aardvark Care', 'test', 10, 'low', 'open')`).run()
  db.prepare("INSERT INTO Queue (service_id) VALUES ('2')").run()
  serveRun(at('2026-12-01T09:00:00Z'), 3, 8)
  const { perService } = backtestWaitEstimates(db)
  assert.deepEqual(perService.map((row) => row.service), ['Aardvark Care', 'Clinic'])
  assert.equal(perService[0].visits, 0)
  assert.equal(perService[1].visits, 3)
})
