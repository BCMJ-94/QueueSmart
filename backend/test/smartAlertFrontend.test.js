import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// Same approach as waitTimeFrontend.test.js: the page is one HTML file, so the helper is pulled out
// of its inline script and run in an isolated context with a stub for the state.
const html = readFileSync(new URL('../../frontend/index.html', import.meta.url), 'utf8')
const suggestionSource = html.match(/function suggestionHtml[\s\S]*?\n}\n/)?.[0]
const escapeSource = html.match(/function escapeHtml.*\n/)?.[0]

function suggestionWith(suggestion, my = null) {
  const context = vm.createContext({ S: { my } })
  vm.runInContext(`${escapeSource}\n${suggestionSource}\nglobalThis.result = suggestionHtml(${JSON.stringify(suggestion)})`, context)
  return context.result
}

const sample = { serviceId: 'abc-123', serviceName: 'Walk-in', waiting: 2, estimatedWaitMinutes: 5, savingMinutes: 10 }

test('the page defines the suggestion helper', () => {
  assert.ok(suggestionSource, 'suggestionHtml was not found in frontend/index.html')
  assert.ok(escapeSource, 'escapeHtml was not found in frontend/index.html')
})

test('no suggestion shows nothing', () => {
  assert.equal(suggestionWith(null), '')
})

test('a suggestion shows the service, its estimate, the saving and a Join instead button', () => {
  const text = suggestionWith(sample)
  assert.match(text, /<b>Walk-in<\/b>/)
  assert.match(text, /about <b>5 min<\/b>/)
  assert.match(text, /10 min faster, 2 waiting/)
  assert.match(text, /onclick="joinInstead\('abc-123'\)">Join instead<\/button>/)
  assert.doesNotMatch(text, /leave your current spot/)
})

test('when the user is already queued the suggestion warns that they will leave their spot', () => {
  assert.match(suggestionWith(sample, 'svc-1'), /You will leave your current spot/)
})

test('service names and ids are escaped', () => {
  const text = suggestionWith({ ...sample, serviceName: '<img src=x onerror=alert(1)>', serviceId: "a'b" })
  assert.doesNotMatch(text, /<img/)
  assert.match(text, /&lt;img/)
  assert.doesNotMatch(text, /joinInstead\('a'b'\)/)
})

test('the Join Queue and Queue Status screens both show the suggestion, and the page polls for alerts', () => {
  const joinView = html.slice(html.indexOf(' join(){'), html.indexOf(' // USER: current position'))
  const statusView = html.slice(html.indexOf(' status(){'), html.indexOf(' // USER: past queues'))
  assert.match(joinView, /suggestionHtml\(e\?\.suggestion\)/)
  assert.match(joinView, /Estimated wait: <b>\$\{est\} min<\/b>/)
  assert.match(statusView, /suggestionHtml\(S\.myEntry\?\.suggestion\)/)
  assert.match(statusView, /Estimated wait: \$\{waitText\(p, s\.dur\)\}/)
  assert.match(html, /type === 'wait_alert'/)
  assert.match(html, /queueApi\.switchTo\(id\)/)
})

test('the page no longer calls the removed /api/activity endpoint', () => {
  assert.doesNotMatch(html, /\/api\/activity/)
  assert.doesNotMatch(html, /recordQueueActivity/)
})

test('the admin Queues screen has the helpers it calls and loads the real queue when opened', () => {
  for (const name of ['loadQueue', 'applyQueue', 'fail']) {
    assert.match(html, new RegExp(`(async )?function ${name}\\(`), `${name} is called by the Queues screen but not defined`)
  }
  assert.match(html, /v === 'qm'\) loadServices/)
  assert.match(html, /queueApi\.listQueue\(id\)/)
  assert.doesNotMatch(html, /S\.qsel=\+this\.value/)   // service ids are text, +"abc-123" is NaN
})
