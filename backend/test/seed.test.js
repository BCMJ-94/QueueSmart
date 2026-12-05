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

test('demo seed fills optional smart-wait timestamps when those columns exist', () => {
  const db = openDatabase(':memory:')
  try {
    db.exec('ALTER TABLE QueueEntry ADD COLUMN served_at TEXT; ALTER TABLE QueueEntry ADD COLUMN left_at TEXT;')
    seedDemoData(db, { now: new Date('2026-12-02T12:00:00.000Z') })
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM QueueEntry WHERE served_at IS NOT NULL').get().n > 0)
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM QueueEntry WHERE left_at IS NOT NULL').get().n > 0)
  } finally { db.close() }
})
