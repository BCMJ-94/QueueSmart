// Reporting module (administrators only; the routes in reportRoutes.js check the role).
// Builds three reports straight from the database with SQL:
//
//   users(filters)     every user and their queue participation history (from the History table)
//   services(filters)  every service and its queue activity (from Queue + QueueEntry)
//   stats(filters)     queue usage statistics: people served, average wait, busiest service, joins per day
//
// filters = { from, to, serviceId }, all optional:
//   from / to   'YYYY-MM-DD' dates, both days included
//   serviceId   only include activity for this one service
//
// toCsv(type, report) turns any of the three reports into CSV text for downloading.
//
// How wait time is measured: from when the person joined (QueueEntry.join_time) to when they
// were served (the matching 'Served' row in History). If QueueEntry later gets its own
// served_at column, waitMinutesSql is the only place to change.

import { validateFields } from './validation.js'

export class ReportError extends Error {
  constructor(status, message, errors) {
    super(message)
    this.name = 'ReportError'
    this.status = status
    this.errors = errors
  }
}

export const REPORT_TYPES = ['users', 'services', 'stats']

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const FILTER_RULES = {
  from: { label: 'Start date', type: 'string', pattern: DATE_PATTERN, patternMessage: 'Start date must be a date like 2026-11-30.' },
  to: { label: 'End date', type: 'string', pattern: DATE_PATTERN, patternMessage: 'End date must be a date like 2026-11-30.' },
  serviceId: { label: 'Service', type: 'string', maxLength: 100 },
}

function isRealDate(text) {
  const date = new Date(`${text}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text
}

function nextDay(text) {
  const date = new Date(`${text}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

// Checks the filters and turns them into the values the SQL needs.
// Timestamps are stored as ISO text ('2026-11-30T14:05:00.000Z'), so comparing them with
// 'YYYY-MM-DD' text works: on or after `from`, and before the day after `to`.
export function parseFilters(input = {}) {
  const raw = {}
  for (const key of Object.keys(FILTER_RULES)) {
    const value = input[key]
    if (value !== undefined && value !== null && String(value).trim() !== '') raw[key] = String(value).trim()
  }

  const errors = validateFields(raw, FILTER_RULES)
  if (raw.from && !errors.from && !isRealDate(raw.from)) errors.from = 'Start date is not a real date.'
  if (raw.to && !errors.to && !isRealDate(raw.to)) errors.to = 'End date is not a real date.'
  if (raw.from && raw.to && !errors.from && !errors.to && raw.from > raw.to) {
    errors.to = 'End date must be on or after the start date.'
  }
  if (Object.keys(errors).length > 0) {
    throw new ReportError(400, 'Check the report filters and try again.', errors)
  }

  return {
    from: raw.from ?? null,
    to: raw.to ?? null,
    serviceId: raw.serviceId ?? null,
    // values bound into the SQL
    start: raw.from ?? '0000-01-01',
    end: raw.to ? nextDay(raw.to) : '9999-12-31',
  }
}

// Minutes between joining and the first 'Served' History row for the same user and service.
const waitMinutesSql = `
  (julianday((
     SELECT MIN(h.occurred_at) FROM History h
     WHERE h.user_id = e.user_id AND h.service_id = q.service_id
       AND h.outcome = 'Served' AND h.occurred_at >= e.join_time
   )) - julianday(e.join_time)) * 24 * 60`

const round1 = (value) => (value == null ? null : Math.round(value * 10) / 10)

export function createReportService({ db, now = () => new Date().toISOString() } = {}) {
  if (!db) throw new TypeError('A database connection is required.')

  const sql = {
    users: db.prepare(`
      SELECT u.user_id AS userId, u.email, p.full_name AS fullName, u.role, u.created_at AS createdAt
      FROM UserCredentials u
      LEFT JOIN UserProfile p ON p.email = u.email
      ORDER BY u.email`),

    historyInRange: db.prepare(`
      SELECT h.user_id AS userId, h.service_id AS serviceId,
             COALESCE(s.name, h.service_name) AS serviceName, h.outcome, h.occurred_at AS occurredAt
      FROM History h
      LEFT JOIN Service s ON s.service_id = h.service_id
      WHERE h.occurred_at >= :start AND h.occurred_at < :end
        AND (:serviceId IS NULL OR h.service_id = :serviceId)
      ORDER BY h.occurred_at, h.history_id`),

    services: db.prepare(`
      SELECT s.service_id AS serviceId, s.name, s.description, s.duration, s.priority, s.status,
        COUNT(e.entry_id) AS joined,
        COALESCE(SUM(e.status = 'served'), 0) AS served,
        COALESCE(SUM(e.status = 'canceled'), 0) AS canceled,
        COALESCE(SUM(e.status = 'waiting'), 0) AS waiting,
        AVG(CASE WHEN e.status = 'served' THEN ${waitMinutesSql} END) AS averageWaitMinutes
      FROM Service s
      LEFT JOIN Queue q ON q.service_id = s.service_id
      LEFT JOIN QueueEntry e ON e.queue_id = q.queue_id
        AND e.join_time >= :start AND e.join_time < :end
      WHERE (:serviceId IS NULL OR s.service_id = :serviceId)
      GROUP BY s.service_id
      ORDER BY s.name`),

    totals: db.prepare(`
      SELECT
        COUNT(e.entry_id) AS totalJoined,
        COALESCE(SUM(e.status = 'served'), 0) AS totalServed,
        COALESCE(SUM(e.status = 'canceled'), 0) AS totalCanceled,
        COALESCE(SUM(e.status = 'waiting'), 0) AS currentlyWaiting,
        COUNT(DISTINCT e.user_id) AS uniqueUsers,
        AVG(CASE WHEN e.status = 'served' THEN ${waitMinutesSql} END) AS averageWaitMinutes,
        MAX(CASE WHEN e.status = 'served' THEN ${waitMinutesSql} END) AS longestWaitMinutes
      FROM QueueEntry e
      JOIN Queue q ON q.queue_id = e.queue_id
      WHERE e.join_time >= :start AND e.join_time < :end
        AND (:serviceId IS NULL OR q.service_id = :serviceId)`),

    busiest: db.prepare(`
      SELECT s.service_id AS serviceId, s.name, COUNT(*) AS joined
      FROM QueueEntry e
      JOIN Queue q ON q.queue_id = e.queue_id
      JOIN Service s ON s.service_id = q.service_id
      WHERE e.join_time >= :start AND e.join_time < :end
        AND (:serviceId IS NULL OR q.service_id = :serviceId)
      GROUP BY s.service_id
      ORDER BY joined DESC, s.name
      LIMIT 1`),

    perDay: db.prepare(`
      SELECT substr(e.join_time, 1, 10) AS date,
        COUNT(*) AS joined,
        COALESCE(SUM(e.status = 'served'), 0) AS served
      FROM QueueEntry e
      JOIN Queue q ON q.queue_id = e.queue_id
      WHERE e.join_time >= :start AND e.join_time < :end
        AND (:serviceId IS NULL OR q.service_id = :serviceId)
      GROUP BY date
      ORDER BY date`),
  }

  const bind = (f) => ({ start: f.start, end: f.end, serviceId: f.serviceId })
  const header = (type, f) => ({
    type,
    generatedAt: now(),
    filters: { from: f.from, to: f.to, serviceId: f.serviceId },
  })

  // 1. Users and their queue participation history
  function users(input) {
    const f = parseFilters(input)
    const historyByUser = new Map()
    for (const row of sql.historyInRange.all(bind(f))) {
      const { userId, ...event } = row
      if (!historyByUser.has(userId)) historyByUser.set(userId, [])
      historyByUser.get(userId).push(event)
    }

    const rows = sql.users.all().map((user) => {
      const history = historyByUser.get(user.userId) ?? []
      const count = (outcome) => history.filter((h) => h.outcome === outcome).length
      return {
        ...user,
        fullName: user.fullName ?? null,
        totals: {
          joined: count('Joined queue'),
          served: count('Served'),
          left: count('Left queue'),
          removed: count('Removed'),
        },
        history,
      }
    })

    // With a service filter, only list the people who used that service
    const filtered = f.serviceId ? rows.filter((row) => row.history.length > 0) : rows
    return { ...header('users', f), users: filtered }
  }

  // 2. Service details and queue activity
  function services(input) {
    const f = parseFilters(input)
    const rows = sql.services.all(bind(f)).map((row) => ({
      ...row,
      averageWaitMinutes: round1(row.averageWaitMinutes),
    }))
    return { ...header('services', f), services: rows }
  }

  // 3. Queue usage statistics
  function stats(input) {
    const f = parseFilters(input)
    const totals = sql.totals.get(bind(f))
    const busiest = sql.busiest.get(bind(f))
    return {
      ...header('stats', f),
      stats: {
        totalJoined: totals.totalJoined,
        totalServed: totals.totalServed,
        totalCanceled: totals.totalCanceled,
        currentlyWaiting: totals.currentlyWaiting,
        uniqueUsers: totals.uniqueUsers,
        averageWaitMinutes: round1(totals.averageWaitMinutes),
        longestWaitMinutes: round1(totals.longestWaitMinutes),
        busiestService: busiest ? { serviceId: busiest.serviceId, name: busiest.name, joined: busiest.joined } : null,
        perDay: sql.perDay.all(bind(f)).map(({ date, joined, served }) => ({ date, joined, served })),
      },
    }
  }

  function generate(type, input) {
    if (!REPORT_TYPES.includes(type)) {
      throw new ReportError(404, `Unknown report "${type}". Use users, services or stats.`)
    }
    return { users, services, stats }[type](input)
  }

  return { users, services, stats, generate }
}

// ---------- CSV export ----------

// Quotes a cell when it contains a comma, quote or line break, and doubles any quotes.
// Text starting with = + - @ gets a leading ' so spreadsheet apps don't run it as a formula.
export function csvCell(value) {
  if (value === null || value === undefined) return ''
  let text = String(value)
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsvText(rows) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

export function toCsv(report) {
  if (report.type === 'users') {
    const rows = [['Email', 'Full name', 'Role', 'Times joined', 'Times served', 'Times left', 'Times removed', 'Service', 'Outcome', 'Date']]
    for (const u of report.users) {
      const base = [u.email, u.fullName, u.role, u.totals.joined, u.totals.served, u.totals.left, u.totals.removed]
      if (u.history.length === 0) rows.push([...base, '', '', ''])
      for (const h of u.history) rows.push([...base, h.serviceName, h.outcome, h.occurredAt])
    }
    return toCsvText(rows)
  }

  if (report.type === 'services') {
    const rows = [['Service', 'Description', 'Expected minutes', 'Priority', 'Status', 'Joined', 'Served', 'Canceled', 'Waiting now', 'Average wait (min)']]
    for (const s of report.services) {
      rows.push([s.name, s.description, s.duration, s.priority, s.status, s.joined, s.served, s.canceled, s.waiting, s.averageWaitMinutes])
    }
    return toCsvText(rows)
  }

  if (report.type === 'stats') {
    const s = report.stats
    const rows = [
      ['Metric', 'Value'],
      ['People who joined a queue', s.totalJoined],
      ['People served', s.totalServed],
      ['People who left or were removed', s.totalCanceled],
      ['Waiting now', s.currentlyWaiting],
      ['Different users', s.uniqueUsers],
      ['Average wait (min)', s.averageWaitMinutes],
      ['Longest wait (min)', s.longestWaitMinutes],
      ['Busiest service', s.busiestService ? `${s.busiestService.name} (${s.busiestService.joined} joined)` : ''],
      [],
      ['Date', 'Joined', 'Served'],
      ...s.perDay.map((d) => [d.date, d.joined, d.served]),
    ]
    return toCsvText(rows)
  }

  throw new ReportError(400, 'Cannot export this report as CSV.')
}
