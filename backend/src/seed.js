import { randomBytes, scryptSync } from 'node:crypto'
import { openDatabase } from './db.js'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEMO_USERS = [
  { id: 'demo-admin-001', email: 'admin.demo@queuesmart.test', name: 'Demo Administrator', role: 'Administrator', password: 'DemoAdmin123!' },
  { id: 'demo-user-001', email: 'ava.demo@queuesmart.test', name: 'Ava Morgan' },
  { id: 'demo-user-002', email: 'ben.demo@queuesmart.test', name: 'Ben Rivera' },
  { id: 'demo-user-003', email: 'chloe.demo@queuesmart.test', name: 'Chloe Taylor' },
  { id: 'demo-user-004', email: 'dan.demo@queuesmart.test', name: 'Daniel Kim' },
  { id: 'demo-user-005', email: 'ella.demo@queuesmart.test', name: 'Ella Brooks' },
  { id: 'demo-user-006', email: 'frank.demo@queuesmart.test', name: 'Frank Chen' },
  { id: 'demo-user-007', email: 'grace.demo@queuesmart.test', name: 'Grace Patel' },
]
const DEMO_SERVICES = [
  { id: 'demo-service-consult', name: 'General Consultation', description: 'Standard consultation with a service representative', duration: 20, priority: 'medium', status: 'open' },
  { id: 'demo-service-urgent', name: 'Priority Support', description: 'Time-sensitive customer support', duration: 10, priority: 'high', status: 'open' },
  { id: 'demo-service-billing', name: 'Billing Assistance', description: 'Questions about invoices and payments', duration: 15, priority: 'low', status: 'closed' },
]

function passwordHash(password) {
  const salt = randomBytes(16).toString('hex')
  return { salt, hash: scryptSync(password, salt, 64).toString('hex') }
}

// Safe to run repeatedly: only rows owned by this demo seed are replaced.
export function seedDemoData(db, { now = new Date() } = {}) {
  db.exec('PRAGMA foreign_keys = ON')
  const removeDemo = db.prepare('DELETE FROM UserCredentials WHERE user_id LIKE \'demo-%\'')
  // Queue rows cascade from Service; History and Notification reference users/services.
  db.prepare("DELETE FROM Queue WHERE service_id LIKE 'demo-service-%'").run()
  db.prepare("DELETE FROM History WHERE user_id LIKE 'demo-user-%' OR service_id LIKE 'demo-service-%'").run()
  db.prepare("DELETE FROM Notification WHERE user_id LIKE 'demo-%' OR service_id LIKE 'demo-service-%'").run()
  db.prepare("DELETE FROM Service WHERE service_id LIKE 'demo-service-%'").run()
  removeDemo.run()

  const addUser = db.prepare(`INSERT INTO UserCredentials
    (user_id,email,password_salt,password_hash,role) VALUES (?,?,?,?,?)`)
  const addProfile = db.prepare('INSERT INTO UserProfile (email,full_name) VALUES (?,?)')
  for (const user of DEMO_USERS) {
    const credentials = passwordHash(user.password || 'DemoUser123!')
    addUser.run(user.id, user.email, credentials.salt, credentials.hash, user.role || 'User')
    addProfile.run(user.email, user.name)
  }

  const addService = db.prepare(`INSERT INTO Service
    (service_id,name,description,duration,priority,status) VALUES (?,?,?,?,?,?)`)
  for (const service of DEMO_SERVICES) addService.run(service.id, service.name, service.description, service.duration, service.priority, service.status)

  const addQueue = db.prepare('INSERT INTO Queue (service_id,status) VALUES (?,?)')
  // served_at is set when someone is served and closed_at when they stop waiting for any reason (served or
  // left); the historical wait estimates read them. Older databases without the columns still seed fine.
  const entryColumns = db.prepare('PRAGMA table_info(QueueEntry)').all().map(column => column.name)
  const hasServedAt = entryColumns.includes('served_at')
  const hasClosedAt = entryColumns.includes('closed_at')
  const insertColumns = ['queue_id', 'user_id', 'position', 'join_time', 'status', ...(hasServedAt ? ['served_at'] : []), ...(hasClosedAt ? ['closed_at'] : [])]
  const addEntry = db.prepare(`INSERT INTO QueueEntry (${insertColumns.join(',')}) VALUES (${insertColumns.map(() => '?').join(',')})`)
  const insertEntry = ({ queueId, userId, position, joinedAt, status, finishedAt = null }) => {
    const values = [queueId, userId, position, joinedAt, status]
    if (hasServedAt) values.push(status === 'served' ? finishedAt : null)
    if (hasClosedAt) values.push(status === 'waiting' ? null : finishedAt)
    addEntry.run(...values)
  }
  const addHistory = db.prepare(`INSERT INTO History (user_id,service_id,service_name,outcome,occurred_at)
    VALUES (?,?,?,?,?)`)
  const queueIds = DEMO_SERVICES.map(s => Number(addQueue.run(s.id, s.status).lastInsertRowid))
  const outcomes = ['served', 'served', 'canceled', 'served', 'served', 'served', 'canceled']
  const start = new Date(now)
  start.setUTCDate(start.getUTCDate() - 27)
  let count = 0
  for (let week = 0; week < 4; week++) {
    for (let serviceIndex = 0; serviceIndex < DEMO_SERVICES.length; serviceIndex++) {
      for (let visit = 0; visit < 2; visit++) {
        const userIndex = (week * 2 + serviceIndex + visit) % (DEMO_USERS.length - 1) + 1
        const user = DEMO_USERS[userIndex]
        const service = DEMO_SERVICES[serviceIndex]
        const joined = new Date(start)
        joined.setUTCDate(joined.getUTCDate() + week * 7 + serviceIndex + visit)
        joined.setUTCHours(9 + visit * 2, 10 + serviceIndex * 5, 0, 0)
        const status = outcomes[count % outcomes.length]
        const joinIso = joined.toISOString()
        const finished = new Date(joined.getTime() + (12 + serviceIndex * 8) * 60000).toISOString()
        insertEntry({ queueId: queueIds[serviceIndex], userId: user.id, position: count + 1, joinedAt: joinIso, status, finishedAt: status === 'waiting' ? null : finished })
        addHistory.run(user.id, service.id, service.name, 'Joined queue', joinIso)
        if (status === 'served') addHistory.run(user.id, service.id, service.name, 'Served', finished)
        if (status === 'canceled') addHistory.run(user.id, service.id, service.name, 'Left queue', finished)
        count++
      }
    }
  }
  // Add two current waiting entries with unique users.
  for (let i = 0; i < 2; i++) {
    const user = DEMO_USERS[1 + i]
    const service = DEMO_SERVICES[0]
    const joined = new Date(now.getTime() - (i + 1) * 4 * 60000).toISOString()
    insertEntry({ queueId: queueIds[0], userId: user.id, position: 100 + i, joinedAt: joined, status: 'waiting' })
    addHistory.run(user.id, service.id, service.name, 'Joined queue', joined)
  }

  return { users: DEMO_USERS.length, services: DEMO_SERVICES.length, queueEntries: count + 2 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const db = openDatabase()
  try {
    const result = seedDemoData(db)
    console.log(`QueueSmart demo data seeded: ${result.users} users, ${result.services} services, ${result.queueEntries} queue entries.`)
    console.log('Demo admin: admin.demo@queuesmart.test / DemoAdmin123!')
    console.log('Demo user: ava.demo@queuesmart.test / DemoUser123!')
  } finally { db.close() }
}
