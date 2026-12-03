import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createApp } from '../src/app.js'
import { createAuthService } from '../src/authService.js'
import { openDatabase } from '../src/db.js'
import { createHistoryService } from '../src/historyService.js'
import { createReportService, csvCell, parseFilters, toCsv } from '../src/reportService.js'
import { createServiceService } from '../src/serviceService.js'

// Builds a small database with known timestamps so every number in the reports can be checked:
//   Advising: Ana served after 10 min (11/20), Ben served after 30 min (11/21), Cara left (11/21)
//   Tutoring: Ana served after 5 min (11/25), Ben still waiting (11/25)
//   Library:  nobody
async function seed() {
  const db = openDatabase(':memory:')
  const authService = createAuthService({ db })
  const serviceService = createServiceService(db)
  const historyService = createHistoryService({ db })

  await authService.seedAdministrator({ email: 'admin@example.com', password: 'admin-password' })
  const ana = (await authService.register({ email: 'ana@example.com', password: 'password-1', fullName: 'Ana Lopez' })).user
  const ben = (await authService.register({ email: 'ben@example.com', password: 'password-2', fullName: 'Ben, "the" Tester' })).user
  const cara = (await authService.register({ email: 'cara@example.com', password: 'password-3' })).user

  const advising = serviceService.create({ name: 'Advising', description: 'Academic advising', duration: 15, priority: 'high' })
  const tutoring = serviceService.create({ name: 'Tutoring', description: 'Math help', duration: 20, priority: 'medium' })
  const library = serviceService.create({ name: 'Library', description: '=1+1 desk', duration: 5, priority: 'low' })

  const queueIds = {}
  for (const service of [advising, tutoring]) {
    queueIds[service.id] = Number(db.prepare('INSERT INTO Queue (service_id) VALUES (?)').run(service.id).lastInsertRowid)
  }

  let position = 1
  function visit(user, service, joinedAt, status, endedAt) {
    db.prepare('INSERT INTO QueueEntry (queue_id, user_id, position, join_time, status) VALUES (?, ?, ?, ?, ?)')
      .run(queueIds[service.id], user.id, position++, joinedAt, status)
    historyService.record({ userId: user.id, serviceId: service.id, serviceName: service.name, outcome: 'Joined queue', occurredAt: joinedAt })
    if (status === 'served') historyService.record({ userId: user.id, serviceId: service.id, serviceName: service.name, outcome: 'Served', occurredAt: endedAt })
    if (status === 'canceled') historyService.record({ userId: user.id, serviceId: service.id, serviceName: service.name, outcome: 'Left queue', occurredAt: endedAt })
  }

  visit(ana, advising, '2026-11-20T15:00:00.000Z', 'served', '2026-11-20T15:10:00.000Z')
  visit(ben, advising, '2026-11-21T15:00:00.000Z', 'served', '2026-11-21T15:30:00.000Z')
  visit(cara, advising, '2026-11-21T16:00:00.000Z', 'canceled', '2026-11-21T16:20:00.000Z')
  visit(ana, tutoring, '2026-11-25T18:00:00.000Z', 'served', '2026-11-25T18:05:00.000Z')
  visit(ben, tutoring, '2026-11-25T18:01:00.000Z', 'waiting')

  const reportService = createReportService({ db, now: () => '2026-12-01T20:00:00.000Z' })
  return { db, authService, serviceService, reportService, services: { advising, tutoring, library } }
}

describe('report filters', () => {
  test('no filters means everything', () => {
    assert.deepEqual(parseFilters(), { from: null, to: null, serviceId: null, start: '0000-01-01', end: '9999-12-31' })
  })

  test('the end date includes the whole day', () => {
    const f = parseFilters({ from: '2026-11-30', to: '2026-12-31' })
    assert.equal(f.start, '2026-11-30')
    assert.equal(f.end, '2027-01-01')
  })

  test('blank values are ignored', () => {
    assert.equal(parseFilters({ from: '  ', serviceId: '' }).serviceId, null)
  })

  test('rejects badly formatted, impossible and reversed dates', () => {
    assert.throws(() => parseFilters({ from: '11/20/2026' }), (e) => e.status === 400 && /Start date must be a date/.test(e.errors.from))
    assert.throws(() => parseFilters({ to: '2026-02-30' }), (e) => e.errors.to === 'End date is not a real date.')
    assert.throws(() => parseFilters({ from: '2026-13-01' }), (e) => e.errors.from === 'Start date is not a real date.')
    assert.throws(() => parseFilters({ from: '2026-12-02', to: '2026-12-01' }), (e) => /on or after/.test(e.errors.to))
  })

  test('rejects a service id that is too long', () => {
    assert.throws(() => parseFilters({ serviceId: 'x'.repeat(101) }), (e) => e.status === 400 && Boolean(e.errors.serviceId))
  })
})

describe('report service', () => {
  let ctx
  before(async () => { ctx = await seed() })

  test('needs a database', () => {
    assert.throws(() => createReportService(), TypeError)
  })

  test('users report lists every user with their history and totals', () => {
    const report = ctx.reportService.users()
    assert.equal(report.type, 'users')
    assert.equal(report.generatedAt, '2026-12-01T20:00:00.000Z')
    assert.deepEqual(report.users.map((u) => u.email), ['admin@example.com', 'ana@example.com', 'ben@example.com', 'cara@example.com'])

    const ana = report.users.find((u) => u.email === 'ana@example.com')
    assert.equal(ana.fullName, 'Ana Lopez')
    assert.equal(ana.role, 'User')
    assert.deepEqual(ana.totals, { joined: 2, served: 2, left: 0, removed: 0 })
    assert.equal(ana.history.length, 4)
    assert.deepEqual(ana.history[0], { serviceId: ctx.services.advising.id, serviceName: 'Advising', outcome: 'Joined queue', occurredAt: '2026-11-20T15:00:00.000Z' })

    const cara = report.users.find((u) => u.email === 'cara@example.com')
    assert.equal(cara.fullName, null)
    assert.deepEqual(cara.totals, { joined: 1, served: 0, left: 1, removed: 0 })

    const admin = report.users.find((u) => u.email === 'admin@example.com')
    assert.deepEqual(admin.history, [])
  })

  test('users report with a service filter only lists people who used it', () => {
    const report = ctx.reportService.users({ serviceId: ctx.services.tutoring.id })
    assert.deepEqual(report.users.map((u) => u.email), ['ana@example.com', 'ben@example.com'])
    assert.ok(report.users.every((u) => u.history.every((h) => h.serviceName === 'Tutoring')))
    assert.equal(report.filters.serviceId, ctx.services.tutoring.id)
  })

  test('users report with a date range only counts activity in that range', () => {
    const report = ctx.reportService.users({ from: '2026-11-21', to: '2026-11-21' })
    const ben = report.users.find((u) => u.email === 'ben@example.com')
    assert.deepEqual(ben.totals, { joined: 1, served: 1, left: 0, removed: 0 })
    assert.deepEqual(report.users.find((u) => u.email === 'ana@example.com').history, [])
  })

  test('services report counts activity and average wait per service', () => {
    const report = ctx.reportService.services()
    assert.deepEqual(report.services.map((s) => s.name), ['Advising', 'Library', 'Tutoring'])

    const advising = report.services.find((s) => s.name === 'Advising')
    assert.equal(advising.description, 'Academic advising')
    assert.equal(advising.duration, 15)
    assert.equal(advising.priority, 'high')
    assert.equal(advising.status, 'closed')
    assert.deepEqual([advising.joined, advising.served, advising.canceled, advising.waiting], [3, 2, 1, 0])
    assert.equal(advising.averageWaitMinutes, 20)   // (10 + 30) / 2

    const tutoring = report.services.find((s) => s.name === 'Tutoring')
    assert.deepEqual([tutoring.joined, tutoring.served, tutoring.waiting], [2, 1, 1])
    assert.equal(tutoring.averageWaitMinutes, 5)

    const library = report.services.find((s) => s.name === 'Library')
    assert.deepEqual([library.joined, library.served, library.averageWaitMinutes], [0, 0, null])
  })

  test('services report respects the date range and service filter', () => {
    const byDate = ctx.reportService.services({ from: '2026-11-21', to: '2026-11-22' })
    const advising = byDate.services.find((s) => s.name === 'Advising')
    assert.deepEqual([advising.joined, advising.served, advising.averageWaitMinutes], [2, 1, 30])

    const one = ctx.reportService.services({ serviceId: ctx.services.library.id })
    assert.deepEqual(one.services.map((s) => s.name), ['Library'])
  })

  test('stats report gives the overall numbers', () => {
    const { stats } = ctx.reportService.stats()
    assert.equal(stats.totalJoined, 5)
    assert.equal(stats.totalServed, 3)
    assert.equal(stats.totalCanceled, 1)
    assert.equal(stats.currentlyWaiting, 1)
    assert.equal(stats.uniqueUsers, 3)
    assert.equal(stats.averageWaitMinutes, 15)   // (10 + 30 + 5) / 3
    assert.equal(stats.longestWaitMinutes, 30)
    assert.deepEqual(stats.busiestService, { serviceId: ctx.services.advising.id, name: 'Advising', joined: 3 })
    assert.deepEqual(stats.perDay, [
      { date: '2026-11-20', joined: 1, served: 1 },
      { date: '2026-11-21', joined: 2, served: 1 },
      { date: '2026-11-25', joined: 2, served: 1 },
    ])
  })

  test('stats report with nothing in range has zeros and no busiest service', () => {
    const { stats } = ctx.reportService.stats({ from: '2025-01-01', to: '2025-01-31' })
    assert.equal(stats.totalJoined, 0)
    assert.equal(stats.totalServed, 0)
    assert.equal(stats.averageWaitMinutes, null)
    assert.equal(stats.busiestService, null)
    assert.deepEqual(stats.perDay, [])
  })

  test('generate picks the report by name and rejects unknown names', () => {
    assert.equal(ctx.reportService.generate('stats').type, 'stats')
    assert.throws(() => ctx.reportService.generate('secrets'), (e) => e.status === 404)
  })
})

describe('CSV export', () => {
  let ctx
  before(async () => { ctx = await seed() })

  test('csvCell quotes commas, quotes and line breaks and blocks formulas', () => {
    assert.equal(csvCell(null), '')
    assert.equal(csvCell(undefined), '')
    assert.equal(csvCell(12), '12')
    assert.equal(csvCell(-3), '-3')
    assert.equal(csvCell('plain'), 'plain')
    assert.equal(csvCell('a,b'), '"a,b"')
    assert.equal(csvCell('say "hi"'), '"say ""hi"""')
    assert.equal(csvCell('two\nlines'), '"two\nlines"')
    assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)")
    assert.equal(csvCell('@cmd'), "'@cmd")
  })

  test('users CSV has one row per history event and a row for users with none', () => {
    const lines = toCsv(ctx.reportService.users()).trimEnd().split('\r\n')
    assert.equal(lines[0], 'Email,Full name,Role,Times joined,Times served,Times left,Times removed,Service,Outcome,Date')
    assert.equal(lines[1], 'admin@example.com,,Administrator,0,0,0,0,,,')
    assert.ok(lines.includes('ana@example.com,Ana Lopez,User,2,2,0,0,Advising,Served,2026-11-20T15:10:00.000Z'))
    assert.ok(lines.some((l) => l.startsWith('ben@example.com,"Ben, ""the"" Tester",User')))
    assert.equal(lines.length, 1 + 1 + 4 + 3 + 2)
  })

  test('services CSV has one row per service', () => {
    const lines = toCsv(ctx.reportService.services()).trimEnd().split('\r\n')
    assert.equal(lines[0], 'Service,Description,Expected minutes,Priority,Status,Joined,Served,Canceled,Waiting now,Average wait (min)')
    assert.equal(lines[1], 'Advising,Academic advising,15,high,closed,3,2,1,0,20')
    assert.equal(lines[2], "Library,'=1+1 desk,5,low,closed,0,0,0,0,")
    assert.equal(lines.length, 4)
  })

  test('stats CSV lists the metrics then joins per day', () => {
    const csv = toCsv(ctx.reportService.stats())
    assert.ok(csv.includes('People served,3\r\n'))
    assert.ok(csv.includes('Average wait (min),15\r\n'))
    assert.ok(csv.includes('Busiest service,Advising (3 joined)\r\n'))
    assert.ok(csv.includes('\r\n\r\nDate,Joined,Served\r\n2026-11-20,1,1\r\n'))
    const empty = toCsv(ctx.reportService.stats({ from: '2025-01-01', to: '2025-01-01' }))
    assert.ok(empty.includes('Busiest service,\r\n'))
  })

  test('refuses a report it does not know how to export', () => {
    assert.throws(() => toCsv({ type: 'other' }), (e) => e.status === 400)
  })
})

describe('report API', () => {
  let ctx, server, baseUrl, adminToken, userToken

  before(async () => {
    ctx = await seed()
    const app = createApp({ authService: ctx.authService, db: ctx.db, serviceService: ctx.serviceService, reportService: ctx.reportService })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`
    adminToken = (await ctx.authService.login({ email: 'admin@example.com', password: 'admin-password' })).token
    userToken = (await ctx.authService.login({ email: 'ana@example.com', password: 'password-1' })).token
  })

  after(() => new Promise((resolve) => server.close(resolve)))

  const get = (path, token) => fetch(baseUrl + path, token ? { headers: { Authorization: `Bearer ${token}` } } : {})

  test('needs a login', async () => {
    const response = await get('/api/reports/stats')
    assert.equal(response.status, 401)
  })

  test('normal users are blocked', async () => {
    const response = await get('/api/reports/users', userToken)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).message, 'Only administrators can do this.')
  })

  test('admins get each report as JSON', async () => {
    for (const type of ['users', 'services', 'stats']) {
      const response = await get(`/api/reports/${type}`, adminToken)
      assert.equal(response.status, 200)
      const { report } = await response.json()
      assert.equal(report.type, type)
    }
  })

  test('filters are passed through', async () => {
    const response = await get(`/api/reports/stats?from=2026-11-21&to=2026-11-21&serviceId=${ctx.services.advising.id}`, adminToken)
    const { report } = await response.json()
    assert.deepEqual(report.filters, { from: '2026-11-21', to: '2026-11-21', serviceId: ctx.services.advising.id })
    assert.equal(report.stats.totalJoined, 2)
  })

  test('bad filters return 400 with field errors', async () => {
    const response = await get('/api/reports/stats?from=2026-12-05&to=2026-12-01', adminToken)
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.message, 'Check the report filters and try again.')
    assert.match(body.errors.to, /on or after/)
  })

  test('an unknown format returns 400', async () => {
    const response = await get('/api/reports/stats?format=xml', adminToken)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).errors.format, 'Format must be json, csv or pdf.')
  })

  test('an unknown report returns 404', async () => {
    const response = await get('/api/reports/secrets', adminToken)
    assert.equal(response.status, 404)
  })

  test('format=pdf downloads a PDF file', async () => {
    const response = await get('/api/reports/services?format=pdf', adminToken)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^application\/pdf/)
    assert.match(response.headers.get('content-disposition'), /queuesmart-services-report-2026-12-01\.pdf/)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-')
  })

  test('format=csv downloads a CSV file', async () => {
    const response = await get('/api/reports/services?format=csv', adminToken)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/csv/)
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="queuesmart-services-report-2026-12-01.csv"')
    const text = await response.text()
    assert.ok(text.startsWith('Service,Description,'))
  })
})
