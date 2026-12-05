import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createApp } from '../src/app.js'
import { createAuthService } from '../src/authService.js'
import { openDatabase } from '../src/db.js'

// Exercise the real Express routes over HTTP, including authentication and SQLite.
const db = openDatabase(':memory:')
const authService = createAuthService({ db })
const app = createApp({ authService, db })
const { notificationService, historyService } = app.locals

// Queue events create notifications and history through these services (queueService does the same in
// server.js), so the tests do the same instead of going through an HTTP endpoint.
function notifyUser(user, type, serviceName = 'Clinic', message) {
  return notificationService.create({
    userId: user.user.id, type, serviceId: 'clinic-1',
    message: message ?? `You're next in line for ${serviceName}. Please get ready.`,
  })
}
function recordHistory(user, outcome) {
  return historyService.record({ userId: user.user.id, serviceId: 'clinic-1', serviceName: 'Clinic', outcome })
}
let server
let baseUrl
let userOne
let userTwo

function listen(expressApp) {
  const instance = expressApp.listen(0, '127.0.0.1')
  return new Promise((resolve) => instance.once('listening', () => resolve(instance)))
}

function request(path, { token, json, ...options } = {}) {
  const headers = new Headers(options.headers)
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json')
    options.body = JSON.stringify(json)
  }
  if (token) headers.set('Authorization', `Bearer ${token}`)
  return fetch(`${baseUrl}${path}`, { ...options, headers })
}

async function register(email) {
  const response = await request('/api/auth/register', {
    method: 'POST',
    json: { email, password: 'valid-password' },
  })
  assert.equal(response.status, 201)
  return response.json()
}

before(async () => {
  server = await listen(app)
  baseUrl = `http://127.0.0.1:${server.address().port}`
  userOne = await register('notifications-one@example.com')
  userTwo = await register('notifications-two@example.com')

  // Notifications and history store a service reference, so create a valid service row.
  db.prepare(`INSERT INTO Service (service_id, name, description, duration, priority, status)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run('clinic-1', 'Clinic', 'General clinic service', 15, 'medium', 'open')
})

after(async () => {
  await new Promise((resolve) => server.close(resolve))
  db.close()
})

test('notification and history endpoints reject requests without authentication', async () => {
  for (const [path, method] of [
    ['/api/notifications', 'GET'],
    ['/api/notifications/read-all', 'PATCH'],
    ['/api/notifications/1/read', 'PATCH'],
    ['/api/history', 'GET'],
  ]) {
    const response = await request(path, { method })
    assert.equal(response.status, 401, `${method} ${path} should require a token`)
  }
})

test('GET notifications returns an empty list and zero unread count initially', async () => {
  const response = await request('/api/notifications', { token: userOne.token })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { notifications: [], unreadCount: 0 })
})

test('GET notifications returns the notifications created for the user with their service and unread state', async () => {
  notifyUser(userOne, 'queue_joined', 'Clinic', 'You joined Clinic. Your position is #2.')
  recordHistory(userOne, 'Joined queue')

  const notifications = await request('/api/notifications', { token: userOne.token })
  const body = await notifications.json()
  assert.equal(body.notifications.length, 1)
  assert.equal(body.unreadCount, 1)
  assert.equal(body.notifications[0].type, 'queue_joined')
  assert.equal(body.notifications[0].message, 'You joined Clinic. Your position is #2.')
  assert.equal(body.notifications[0].read, false)
  assert.equal(body.notifications[0].serviceId, 'clinic-1')
})

test('the old POST /api/activity endpoint no longer exists', async () => {
  for (const token of [undefined, userOne.token]) {
    const response = await request('/api/activity', {
      method: 'POST', token,
      json: { type: 'queue_joined', serviceId: 'clinic-1', serviceName: 'Clinic', position: 2 },
    })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).message, 'Not found.')
  }
  const after = await request('/api/notifications', { token: userOne.token })
  assert.equal((await after.json()).notifications.length, 1)   // nothing was created
})

test('GET history returns only the authenticated user activity', async () => {
  const response = await request('/api/history', { token: userOne.token })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.history.length, 1)
  assert.equal(body.history[0].userId, userOne.user.id)
  assert.equal(body.history[0].outcome, 'Joined queue')

  const otherUser = await request('/api/history', { token: userTwo.token })
  assert.deepEqual((await otherUser.json()).history, [])
})

test('a user cannot read or mark another user notification as read', async () => {
  const notification = notifyUser(userOne, 'next_in_line')

  const forbiddenRead = await request(`/api/notifications/${notification.id}/read`, {
    method: 'PATCH', token: userTwo.token,
  })
  assert.equal(forbiddenRead.status, 404)
  assert.equal((await forbiddenRead.json()).message, 'Notification not found.')

  const ownNotifications = await request('/api/notifications', { token: userTwo.token })
  assert.deepEqual((await ownNotifications.json()).notifications, [])
})

test('PATCH notification read marks one notification as read and updates unread count', async () => {
  const notification = notifyUser(userTwo, 'next_in_line')

  const marked = await request(`/api/notifications/${notification.id}/read`, {
    method: 'PATCH', token: userTwo.token,
  })
  assert.equal(marked.status, 200)
  assert.equal((await marked.json()).notification.read, true)

  const listed = await request('/api/notifications', { token: userTwo.token })
  assert.equal((await listed.json()).unreadCount, 0)
})

test('PATCH read-all marks every notification for the current user only', async () => {
  // Create unread notifications for both users here so this test does not depend on
  // what earlier tests left behind (user two's earlier notification is already read).
  for (const user of [userOne, userTwo]) notifyUser(user, 'next_in_line')
  const response = await request('/api/notifications/read-all', {
    method: 'PATCH', token: userOne.token,
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.unreadCount, 0)
  assert.equal(body.notifications.every((item) => item.read), true)

  // Reading all notifications for user one must not change user two's unread count.
  const other = await request('/api/notifications', { token: userTwo.token })
  assert.equal((await other.json()).unreadCount, 1)
})

test('marking a nonexistent notification as read returns 404', async () => {
  const response = await request('/api/notifications/999999/read', {
    method: 'PATCH', token: userOne.token,
  })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).message, 'Notification not found.')
})
