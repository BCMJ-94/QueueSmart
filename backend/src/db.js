import { readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Database connection for every module.
// Uses SQLite through Node's built-in node:sqlite module (Node 22.13+), so there is
// nothing extra to install. Every service takes `db` as a parameter, and tests pass
// openDatabase(':memory:') to get a fresh, empty database.

const SCHEMA = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')

export const DEFAULT_DATABASE_FILE = 'data/queuesmart.db'

export function openDatabase(file = DEFAULT_DATABASE_FILE) {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true })
  }

  const db = new DatabaseSync(file)
  db.exec(SCHEMA)
  migrate(db)
  return db
}

// schema.sql only uses CREATE TABLE IF NOT EXISTS, so columns added after a database was first
// created must be added here. Every step is safe to run again.
export function migrate(db) {
  const columns = db.prepare('PRAGMA table_info(QueueEntry)').all().map((column) => column.name)
  if (!columns.includes('served_at')) db.exec('ALTER TABLE QueueEntry ADD COLUMN served_at TEXT')
  if (!columns.includes('closed_at')) db.exec('ALTER TABLE QueueEntry ADD COLUMN closed_at TEXT')
  if (!columns.includes('alert_sent_at')) db.exec('ALTER TABLE QueueEntry ADD COLUMN alert_sent_at TEXT')

  // Backfill: for entries served before served_at existed, use the first matching 'Served' History
  // row at or after the join time (the same rule reportService uses to measure waits).
  db.exec(`
    UPDATE QueueEntry
    SET served_at = (
      SELECT MIN(h.occurred_at) FROM History h
      WHERE h.user_id = QueueEntry.user_id
        AND h.service_id = (SELECT q.service_id FROM Queue q WHERE q.queue_id = QueueEntry.queue_id)
        AND h.outcome = 'Served' AND h.occurred_at >= QueueEntry.join_time
    )
    WHERE status = 'served' AND served_at IS NULL;

    UPDATE QueueEntry SET closed_at = served_at
    WHERE status = 'served' AND closed_at IS NULL AND served_at IS NOT NULL;

    CREATE INDEX IF NOT EXISTS QueueEntry_served_idx ON QueueEntry(queue_id, served_at);
  `)
}

// True when SQLite rejected a write because of a UNIQUE constraint.
export function isUniqueViolation(error) {
  return /UNIQUE constraint failed/.test(error?.message ?? '')
}

// Runs fn inside a transaction: all of its writes are saved, or none are.
export function transaction(db, fn) {
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
