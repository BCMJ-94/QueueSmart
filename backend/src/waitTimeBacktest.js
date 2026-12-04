// backend/src/waitTimeBacktest.js
//
// Answers "would history-based estimates have been more accurate?" by replaying past visits.
//
// For every served entry, the estimator is asked what it would have told that person at the moment
// they joined (using only history from before then), and that is compared with their actual wait
// and with the old position x duration figure.
//
//   npm run backtest:wait [path/to/database.db]
//
// Limits to keep in mind:
//   * Position at join is reconstructed (people ahead who were still in line when this person
//     joined). Entries that left before closed_at existed cannot be placed and are skipped.
//   * Only served entries have an actual wait. People who left early are not scored.

import { fileURLToPath } from 'node:url'
import { openDatabase, DEFAULT_DATABASE_FILE } from './db.js'
import { createWaitTimeService } from './waitTimeService.js'

const MS_PER_MINUTE = 60_000
const round1 = (value) => (value == null ? null : Math.round(value * 10) / 10)
const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null)

export function backtestWaitEstimates(db, options = {}) {
  const waitTime = createWaitTimeService({ db, ...options })

  const services = db.prepare(`
    SELECT q.queue_id AS queueId, s.service_id AS serviceId, s.name, s.duration
    FROM Queue q JOIN Service s ON s.service_id = q.service_id
    ORDER BY s.name`).all()
  const served = db.prepare(`
    SELECT entry_id AS entryId, join_time AS joinTime, served_at AS servedAt
    FROM QueueEntry
    WHERE queue_id = ? AND status = 'served' AND served_at IS NOT NULL
    ORDER BY join_time, entry_id`)
  // People already in line when someone joined: joined earlier and left (or were served) later.
  const aheadOf = db.prepare(`
    SELECT COUNT(*) AS total FROM QueueEntry
    WHERE queue_id = ? AND entry_id != ? AND join_time <= ?
      AND COALESCE(closed_at, served_at) > ?`)

  const perService = []
  const everyone = { static: [], historical: [], onlyHistorical: { static: [], historical: [] } }

  for (const service of services) {
    const rows = { static: [], historical: [], onlyHistorical: { static: [], historical: [] } }

    for (const visit of served.all(service.queueId)) {
      const position = aheadOf.get(service.queueId, visit.entryId, visit.joinTime, visit.joinTime).total + 1
      const actual = (Date.parse(visit.servedAt) - Date.parse(visit.joinTime)) / MS_PER_MINUTE
      const guess = waitTime.estimate({
        queueId: service.queueId, position, defaultMinutes: service.duration, at: new Date(visit.joinTime),
      })
      const staticError = Math.abs(position * service.duration - actual)
      const historicalError = Math.abs(guess.minutes - actual)

      rows.static.push(staticError)
      rows.historical.push(historicalError)
      if (guess.basis === 'historical') {
        rows.onlyHistorical.static.push(staticError)
        rows.onlyHistorical.historical.push(historicalError)
      }
    }

    everyone.static.push(...rows.static)
    everyone.historical.push(...rows.historical)
    everyone.onlyHistorical.static.push(...rows.onlyHistorical.static)
    everyone.onlyHistorical.historical.push(...rows.onlyHistorical.historical)
    perService.push({ service: service.name, ...summarize(rows) })
  }

  return { overall: summarize(everyone), perService }
}

// MAE = mean absolute error in minutes (lower is better)
function summarize(rows) {
  const staticMae = mean(rows.static)
  const historicalMae = mean(rows.historical)
  const subsetStatic = mean(rows.onlyHistorical.static)
  const subsetHistorical = mean(rows.onlyHistorical.historical)
  return {
    visits: rows.static.length,
    estimatedFromHistory: rows.onlyHistorical.static.length,
    staticMae: round1(staticMae),
    historicalMae: round1(historicalMae),
    // The same comparison, limited to visits where history was actually used
    staticMaeWhereHistoryUsed: round1(subsetStatic),
    historicalMaeWhereHistoryUsed: round1(subsetHistorical),
    improvementPercent: subsetStatic ? round1(((subsetStatic - subsetHistorical) / subsetStatic) * 100) : null,
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = openDatabase(process.argv[2] ?? DEFAULT_DATABASE_FILE)
  const { overall, perService } = backtestWaitEstimates(db)
  console.table(perService)
  console.log('Overall:', overall)
  db.close()
}
