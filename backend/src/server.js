import { createApp } from './app.js'
import { createAuthService } from './authService.js'
import { createNotificationService } from './notificationService.js'
import { createHistoryService } from './historyService.js'
import { openDatabase } from './db.js'
import { createServiceService } from './serviceService.js'
import { createQueueService } from './queueService.js'
import { createWaitTimeService } from './waitTimeService.js'

const port = Number(process.env.PORT ?? 3001)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port.')

const db = openDatabase()
const authService = createAuthService({ db })
const serviceService = createServiceService(db)
const notificationService = createNotificationService({ db })
const historyService = createHistoryService({ db })
const adminEmail = process.env.ADMIN_EMAIL
const adminPassword = process.env.ADMIN_PASSWORD
if (Boolean(adminEmail) !== Boolean(adminPassword)) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to seed an administrator.')
if (adminEmail && adminPassword && !authService.getUserForEmail?.(adminEmail)) {
  try { await authService.seedAdministrator({ email: adminEmail, password: adminPassword }) }
  catch (error) { if (!/already exists/i.test(error.message)) throw error }
}

// Optional business time zone for time-of-day patterns, as minutes from UTC (Chicago winter: -360).
// Unset means the server's own time zone.
function utcOffsetFromEnv(value) {
  if (value === undefined || value === '') return undefined
  const offset = Number(value)
  if (!Number.isInteger(offset) || offset < -840 || offset > 840) throw new Error('WAIT_ESTIMATE_UTC_OFFSET_MINUTES must be whole minutes between -840 and 840.')
  return offset
}

// Opt-in: set HISTORICAL_WAIT_ESTIMATES=true to estimate waits from past queue activity
// instead of position x configured minutes.
const waitTimeService = ['true', '1'].includes(String(process.env.HISTORICAL_WAIT_ESTIMATES).toLowerCase())
  ? createWaitTimeService({ db, utcOffsetMinutes: utcOffsetFromEnv(process.env.WAIT_ESTIMATE_UTC_OFFSET_MINUTES) })
  : undefined

const queueService = createQueueService({
  db,
  estimateWait: waitTimeService?.estimate,
  getService: (id) => serviceService.getById(id) ?? undefined,
  recordHistory: (event) => historyService.record(event),
  getUserEmail: (userId) => authService.getUserById(userId)?.email,
  notify: (event) => notificationService.create(event),
})
const app = createApp({ authService, db, serviceService, queueService,
  frontendOrigin: process.env.FRONTEND_ORIGIN, notificationService, historyService })
const server = app.listen(port, () => console.log(`QueueSmart API listening on http://localhost:${port}`))

function shutdown() {
  server.close(() => { db.close(); console.log('QueueSmart API server and database connection closed.') })
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
