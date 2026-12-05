import test from 'node:test'
import assert from 'node:assert/strict'
import { generateReportPdf } from '../src/reportPdf.js'

test('PDF report generator returns a valid PDF buffer', async () => {
  const pdf = await generateReportPdf({
    type: 'services', generatedAt: '2026-12-02T12:00:00.000Z',
    filters: { from: '2026-11-01', to: '2026-12-02', serviceId: null },
    services: [{ name: 'General Consultation', duration: 20, priority: 'medium', status: 'open', joined: 12, served: 9, canceled: 1, waiting: 2, averageWaitMinutes: 14.5 }],
  })
  assert.ok(Buffer.isBuffer(pdf))
  assert.ok(pdf.length > 500)
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
})
