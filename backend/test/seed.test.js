import test from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase } from '../src/db.js'
import { seedDemoData } from '../src/seed.js'

test('demo seed creates reportable users, services and queue history', () => {
  const db = openDatabase(':memory:')
  try {
    const result = seedDemoData(db, { now: new Date('2026-12-02T12:00:00.000Z') })
    assert.equal(result.users, 8)
    assert.equal(result.services, 3)
    assert.equal(result.queueEntries, 26)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM History WHERE outcome = 'Served'").get().n > 0, true)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM QueueEntry WHERE status = 'waiting'").get().n, 2)
    // Re-running should replace the demo records rather than duplicate them.
    seedDemoData(db, { now: new Date('2026-12-02T12:00:00.000Z') })
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM UserCredentials WHERE user_id LIKE 'demo-%'").get().n, 8)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM QueueEntry").get().n, 26)
  } finally { db.close() }
})

test('demo seed fills served_at for served visits and closed_at for every finished visit', () => {
  const db = openDatabase(':memory:')
  try {
    seedDemoData(db, { now: new Date('2026-12-02T12:00:00.000Z') })
    const count = (where) => db.prepare(`SELECT COUNT(*) AS n FROM QueueEntry WHERE ${where}`).get().n
    assert.ok(count("status = 'served'") > 0 && count("status = 'canceled'") > 0)
    assert.equal(count("status = 'served' AND (served_at IS NULL OR closed_at IS NULL)"), 0)
    assert.equal(count("status = 'canceled' AND (served_at IS NOT NULL OR closed_at IS NULL)"), 0)
    assert.equal(count("status = 'waiting' AND (served_at IS NOT NULL OR closed_at IS NOT NULL)"), 0)
  } finally { db.close() }
})
