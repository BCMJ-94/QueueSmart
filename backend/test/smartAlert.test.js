import assert from 'node:assert/strict'
import test from 'node:test'
import { QueueError, createQueueService } from '../src/queueService.js'
import { openDatabase } from '../src/db.js'

// Smart alert and "join instead" suggestion, tested against the real queue service and SQLite.
// Services: Clinic (5 min each) and Walk-in (5 min each) are open, Lab (5 min) is closed, and
// Slow Care takes 20 min per person. Durations are small so a few serves cross the 10-minute line.
function setup({ withEstimator = false, ...options } = {}) {
  const db = openDatabase(':memory:')
  const catalog = new Map([
    ['1', { id: '1', name: 'Clinic', duration: 5, open: true }],
    ['2', { id: '2', name: 'Walk-in', duration: 5, open: true }],
    ['3', { id: '3', name: 'Lab', duration: 5, open: false }],
    ['4', { id: '4', name: 'Slow Care', duration: 20, open: true }],
  ])
  const addService = db.prepare(`INSERT INTO Service (service_id, name, description, duration, priority, status)
    VALUES (?, ?, 'test', ?, 'medium', 'open')`)
  for (const s of catalog.values()) addService.run(s.id, s.name, s.duration)
  const addUser = db.prepare("INSERT INTO UserCredentials (user_id, email, password_salt, password_hash) VALUES (?, ?, 's', 'h')")
  for (let i = 1; i <= 12; i++) addUser.run(`u${i}`, `u${i}@example.com`)

  const notifications = []
  const history = []
  const queue = createQueueService({
    db,
    getService: (id) => catalog.get(String(id)),
    listServices: () => [...catalog.values()],
    recordHistory: (event) => history.push(event),
    getUserEmail: (userId) => `${userId}@example.com`,
    notify: (event) => notifications.push(event),
    ...options,
  })
  const alertsFor = (userId) => notifications.filter((n) => n.userId === userId && n.type === 'wait_alert')
  return { db, queue, catalog, notifications, history, alertsFor }
}

const joinAll = (queue, serviceId, users) => users.forEach((user) => queue.join(user, serviceId))

// ---------- smart alert ----------

test('nobody is alerted just for joining', () => {
  const { queue, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3', 'u4'])
  for (const user of ['u1', 'u2', 'u3', 'u4']) assert.equal(alertsFor(user).length, 0)
})

test('a person is alerted once when their wait drops to 10 minutes, and never again', () => {
  const { queue, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3', 'u4'])      // u4 is #4 = 20 min

  queue.serveNext('1')                                // u4 is #3 = 15 min
  assert.equal(alertsFor('u4').length, 0)

  queue.serveNext('1')                                // u4 is #2 = 10 min
  assert.equal(alertsFor('u4').length, 1)
  const alert = alertsFor('u4')[0]
  assert.match(alert.message, /Your wait at Clinic is down to about 10 min/)
  assert.equal(alert.serviceId, '1')

  queue.serveNext('1')                                // u4 is #1 = 5 min: already alerted
  assert.equal(alertsFor('u4').length, 1)
})

test('people further back are alerted later, each exactly once', () => {
  const { queue, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3', 'u4', 'u5'])
  queue.serveNext('1')
  queue.serveNext('1')                                // u3 #1 = 5, u4 #2 = 10, u5 #3 = 15
  assert.deepEqual(['u3', 'u4', 'u5'].map((u) => alertsFor(u).length), [1, 1, 0])
  queue.serveNext('1')                                // u5 #2 = 10
  assert.deepEqual(['u3', 'u4', 'u5'].map((u) => alertsFor(u).length), [1, 1, 1])
})

test('joining with a wait already under 10 minutes sends no alert now or later', () => {
  const { queue, alertsFor } = setup()
  queue.join('u1', '1')
  queue.join('u2', '1')                               // #2 = 10 min at the moment of joining
  queue.serveNext('1')
  assert.equal(alertsFor('u2').length, 0)
})

test('leaving, being removed and moving up also trigger the alert', () => {
  const { queue, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])             // u3 #3 = 15
  queue.leave('u1')                                   // u3 #2 = 10
  assert.equal(alertsFor('u3').length, 1)

  joinAll(queue, '2', ['u4', 'u5', 'u6'])             // u6 #3 = 15 in Walk-in
  const entry = queue.list('2')[0]
  queue.remove('2', entry.entryId)                    // u6 #2 = 10
  assert.equal(alertsFor('u6').length, 1)

  const moved = setup()
  joinAll(moved.queue, '1', ['u1', 'u2', 'u3'])       // u3 #3 = 15
  moved.queue.move('1', moved.queue.list('1')[2].entryId, 'up')   // u3 #2 = 10
  assert.equal(moved.alertsFor('u3').length, 1)
})

test('the alert only goes to people in the queue that changed', () => {
  const { queue, notifications } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  joinAll(queue, '2', ['u4', 'u5', 'u6'])
  queue.serveNext('1')
  const alerted = notifications.filter((n) => n.type === 'wait_alert').map((n) => n.userId)
  assert.deepEqual(alerted, ['u3'])
})

test('the alert mentions a faster service when there is one', () => {
  const { queue, alertsFor } = setup({ alertMinutes: 25 })   // higher threshold so slow Slow Care (20 min each) can alert
  joinAll(queue, '4', ['u1', 'u2'])                   // u2 #2 = 40 min: no alert yet
  assert.equal(alertsFor('u2').length, 0)
  queue.serveNext('4')                                // u2 #1 = 20 min
  const [alert] = alertsFor('u2')
  assert.match(alert.message, /down to about 20 min/)
  assert.match(alert.message, /Clinic has about 5 min right now\. You can join instead/)
})

test('the alert has no suggestion text when nothing is faster', () => {
  const { queue, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  queue.join('u4', '2')                               // Walk-in is no longer faster than 10 min
  queue.serveNext('1')
  assert.doesNotMatch(alertsFor('u3')[0].message, /join instead/i)
})

test('a failing notifier cannot break the queue action', () => {
  const { queue } = setup({
    notify: (event) => { if (event.type === 'wait_alert') throw new Error('mail server down') },
  })
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  assert.doesNotThrow(() => queue.serveNext('1'))
  assert.equal(queue.myQueue('u3').entry.position, 2)
})

test('the alert threshold can be configured', () => {
  const { queue, alertsFor } = setup({ alertMinutes: 5 })
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  queue.serveNext('1')                                // u3 #2 = 10: not yet
  assert.equal(alertsFor('u3').length, 0)
  queue.serveNext('1')                                // u3 #1 = 5
  assert.equal(alertsFor('u3').length, 1)
})

// ---------- suggestion ----------

test('myQueue suggests the open service with the shortest wait when it saves at least 5 minutes', () => {
  const { queue } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])             // u3 waits 15 min
  const { suggestion } = queue.myQueue('u3').entry
  assert.deepEqual(suggestion, {
    serviceId: '2', serviceName: 'Walk-in', waiting: 0, estimatedWaitMinutes: 5, savingMinutes: 10,
  })
})

test('no suggestion when the saving is under 5 minutes, or the alternatives are closed or the same service', () => {
  const { queue, catalog } = setup()
  queue.join('u1', '1')
  queue.join('u2', '1')                               // u2 waits 10; Walk-in would be 5, saving exactly 5 -> suggested
  assert.equal(queue.myQueue('u2').entry.suggestion?.serviceId, '2')

  joinAll(queue, '2', ['u3'])                         // Walk-in now 10 min: saving 0
  assert.equal(queue.myQueue('u2').entry.suggestion, null)

  catalog.get('2').open = false                       // closed services are never suggested
  catalog.get('4').duration = 1
  assert.equal(queue.myQueue('u2').entry.suggestion?.serviceId, '4')
  catalog.get('4').open = false
  assert.equal(queue.myQueue('u2').entry.suggestion, null)
})

test('the suggestion is left out entirely when no service list is configured', () => {
  const { queue } = setup({ listServices: undefined })
  queue.join('u1', '1')
  assert.equal('suggestion' in queue.myQueue('u1').entry, false)
  assert.deepEqual(queue.estimates('u1'), { services: [] })
})

test('estimates lists every service with the wait if joined now, and suggestions for the Join screen', () => {
  const { queue } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  const byId = Object.fromEntries(queue.estimates('u4').services.map((s) => [s.serviceId, s]))

  assert.equal(byId['1'].waiting, 3)
  assert.equal(byId['1'].estimatedWaitMinutes, 20)    // u4 would be #4 x 5 min
  assert.equal(byId['1'].joined, false)
  assert.equal(byId['1'].suggestion.serviceId, '2')
  assert.equal(byId['2'].estimatedWaitMinutes, 5)
  assert.equal(byId['2'].suggestion, null)            // nothing is 5 min faster than 5
  assert.equal(byId['3'].open, false)
  assert.equal(byId['3'].suggestion, null)
  assert.equal(byId['4'].estimatedWaitMinutes, 20)
  assert.equal(byId['4'].suggestion.serviceId, '2')   // 20 vs 5
})

test('estimates shows the user their own wait where they are already queued', () => {
  const { queue } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  const mine = queue.estimates('u2').services.find((s) => s.serviceId === '1')
  assert.equal(mine.joined, true)
  assert.equal(mine.estimatedWaitMinutes, 10)
  assert.equal(mine.waiting, 3)
})

test('with a history-based estimator the suggestion and alert use its numbers', () => {
  const seen = []
  const { queue } = setup({
    estimateWait: ({ position, defaultMinutes }) => {
      seen.push(position)
      return { minutes: position * 2, low: null, high: null, basis: 'historical', sampleSize: 9 }
    },
  })
  joinAll(queue, '1', ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'])   // u6 #6 = 12 min with this estimator
  assert.equal(queue.myQueue('u6').entry.estimatedWaitMinutes, 12)
  queue.serveNext('1')                                         // u6 #5 = 10 min
  assert.equal(queue.myQueue('u6').entry.estimatedWaitMinutes, 10)
  assert.ok(seen.length > 0)
})

// ---------- join instead ----------

test('switchTo leaves the old queue, joins the new one at the back, and closes the gap behind the user', () => {
  const { queue, history } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  joinAll(queue, '2', ['u4'])

  const { entry } = queue.switchTo('u2', '2')
  assert.equal(entry.serviceId, '2')
  assert.equal(entry.position, 2)
  assert.deepEqual(queue.list('1').map((e) => `${e.userId}:${e.position}`), ['u1:1', 'u3:2'])
  assert.deepEqual(queue.list('2').map((e) => `${e.userId}:${e.position}`), ['u4:1', 'u2:2'])
  assert.deepEqual(history.filter((e) => e.userId === 'u2').map((e) => e.outcome),
    ['Joined queue', 'Left queue', 'Joined queue'])
})

test('switching away from the front promotes the next person and can trigger their alert', () => {
  const { queue, notifications, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])             // u3 #3 = 15
  queue.switchTo('u1', '2')
  assert.ok(notifications.some((n) => n.userId === 'u2' && n.type === 'next_in_line'))
  assert.equal(alertsFor('u3').length, 1)             // u3 #2 = 10
})

test('switchTo refuses when the user is not queued, is already there, or the target is closed or unknown', () => {
  const { queue } = setup()
  const status = (code) => (error) => error instanceof QueueError && error.status === code

  assert.throws(() => queue.switchTo('u1', '2'), status(409))        // not in a queue
  queue.join('u1', '1')
  assert.throws(() => queue.switchTo('u1', '1'), status(409))        // already there
  assert.throws(() => queue.switchTo('u1', '3'), status(409))        // closed
  assert.throws(() => queue.switchTo('u1', '99'), status(404))       // unknown
  assert.equal(queue.myQueue('u1').entry.serviceId, '1')             // still in the original queue
  assert.equal(queue.myQueue('u1').entry.position, 1)
})

test('switching into a short queue does not send an alert for the new wait', () => {
  const { queue, alertsFor } = setup()
  joinAll(queue, '1', ['u1', 'u2', 'u3'])
  queue.switchTo('u3', '2')                           // #1 in Walk-in = 5 min
  queue.join('u4', '2')
  queue.serveNext('2')
  assert.equal(alertsFor('u3').length, 0)
})
