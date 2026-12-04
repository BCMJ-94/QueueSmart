import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// The frontend is a single HTML page with an inline script, so the helper that formats the wait
// estimate is pulled out of the page source and run in an isolated context with a stub for the state.
const html = readFileSync(new URL('../../frontend/index.html', import.meta.url), 'utf8')
const helper = html.match(/function waitText[\s\S]*?\n}\n/)?.[0]

function waitTextWith(myEntry, position, perPerson) {
  const context = vm.createContext({ S: { myEntry } })
  vm.runInContext(`${helper}\nglobalThis.result = waitText(${position}, ${perPerson})`, context)
  return context.result
}

test('the page defines the waitText helper', () => {
  assert.ok(helper, 'waitText was not found in frontend/index.html')
})

test('without an API entry it shows position x minutes per person', () => {
  assert.equal(waitTextWith(null, 2, 15), '<b>30 min</b>')
})

test('an out-of-date API entry (different position) is ignored', () => {
  const stale = { position: 2, estimatedWaitMinutes: 17, estimateRange: [12, 23], estimateBasis: 'historical' }
  assert.equal(waitTextWith(stale, 3, 15), '<b>45 min</b>')
})

test('a historical estimate shows the minutes, the range and where it comes from', () => {
  const entry = { position: 2, estimatedWaitMinutes: 17, estimateRange: [12, 23], estimateBasis: 'historical' }
  const text = waitTextWith(entry, 2, 15)
  assert.match(text, /<b>17 min<\/b>/)
  assert.match(text, /\(12–23 min\)/)
  assert.match(text, /based on recent activity/)
})

test('a default estimate shows the API minutes without a range or a source label', () => {
  const entry = { position: 2, estimatedWaitMinutes: 30, estimateRange: null, estimateBasis: 'default' }
  assert.equal(waitTextWith(entry, 2, 15), '<b>30 min</b>')
})

test('a range with identical ends is not shown', () => {
  const entry = { position: 1, estimatedWaitMinutes: 8, estimateRange: [8, 8], estimateBasis: 'historical' }
  const text = waitTextWith(entry, 1, 15)
  assert.doesNotMatch(text, /\(8–8 min\)/)
  assert.match(text, /based on recent activity/)
})

test('an entry from an older API without the new fields still works', () => {
  const entry = { position: 1, estimatedWaitMinutes: 15 }
  assert.equal(waitTextWith(entry, 1, 15), '<b>15 min</b>')
})

test('the page keeps the API entry in step with joining, logging in and leaving, and the status view uses it', () => {
  assert.match(html, /myEntry: null/)
  assert.match(html, /S\.myEntry = entry \?\? null;/)          // after login
  assert.match(html, /S\.myEntry = entry;/)                    // after joining
  assert.match(html, /S\.myEntry = null;/)                     // after leaving
  assert.match(html, /Estimated wait: \$\{waitText\(p, s\.dur\)\}/)
})
