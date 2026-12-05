import PDFDocument from 'pdfkit'

const safe = (value) => value === null || value === undefined || value === '' ? '—' : String(value)

function tableRows(report) {
  if (report.type === 'users') {
    const rows = [['Email', 'Name', 'Role', 'Joined', 'Served', 'Left', 'Removed', 'Activity']]
    for (const user of report.users) {
      const events = user.history.length ? user.history : [null]
      for (const event of events) rows.push([
        user.email, user.fullName, user.role, user.totals.joined, user.totals.served,
        user.totals.left, user.totals.removed,
        event ? `${event.serviceName} — ${event.outcome} (${event.occurredAt})` : 'No activity in selected range',
      ])
    }
    return rows
  }
  if (report.type === 'services') return [
    ['Service', 'Duration', 'Priority', 'Status', 'Joined', 'Served', 'Canceled', 'Waiting', 'Avg wait'],
    ...report.services.map(s => [s.name, `${s.duration} min`, s.priority, s.status, s.joined, s.served, s.canceled, s.waiting, s.averageWaitMinutes == null ? '—' : `${s.averageWaitMinutes} min`]),
  ]
  const s = report.stats
  return [
    ['Metric', 'Value'],
    ['People who joined', s.totalJoined], ['People served', s.totalServed],
    ['People who left or were removed', s.totalCanceled], ['Waiting now', s.currentlyWaiting],
    ['Different users', s.uniqueUsers], ['Average wait', s.averageWaitMinutes == null ? '—' : `${s.averageWaitMinutes} min`],
    ['Longest wait', s.longestWaitMinutes == null ? '—' : `${s.longestWaitMinutes} min`],
    ['Busiest service', s.busiestService ? `${s.busiestService.name} (${s.busiestService.joined} joined)` : '—'],
    [], ['Date', 'Joined', 'Served'], ...s.perDay.map(d => [d.date, d.joined, d.served]),
  ]
}

// Returns a PDF buffer so the route and tests can use the same implementation.
export function generateReportPdf(report) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, autoFirstPage: true, bufferPages: true })
      const chunks = []
      doc.on('data', chunk => chunks.push(chunk))
      doc.on('end', () => resolve(Buffer.concat(chunks)))
      doc.on('error', reject)

      const title = `${report.type[0].toUpperCase()}${report.type.slice(1)} Report`
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#65458a').text(`QueueSmart — ${title}`)
      doc.moveDown(0.35).font('Helvetica').fontSize(9).fillColor('#555')
      doc.text(`Generated: ${safe(report.generatedAt)}`)
      const f = report.filters || {}
      doc.text(`Filters: ${f.from || 'Any start'} to ${f.to || 'Present'} | Service: ${f.serviceId || 'All services'}`)
      doc.moveDown()

      const rows = tableRows(report)
      const usableWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right
      const colCount = Math.max(...rows.map(row => row.length))
      const colWidth = usableWidth / colCount
      const rowHeight = report.type === 'users' ? 34 : 25
      let y = doc.y
      rows.forEach((row, index) => {
        if (y + rowHeight > doc.page.height - doc.page.margins.bottom) {
          doc.addPage(); y = doc.page.margins.top
        }
        if (index === 0) doc.rect(doc.page.margins.left, y, usableWidth, rowHeight).fill('#eee7f7')
        row.forEach((value, col) => {
          doc.fillColor(index === 0 ? '#4c3567' : '#292333')
            .font(index === 0 ? 'Helvetica-Bold' : 'Helvetica')
            .fontSize(7.5)
            .text(safe(value), doc.page.margins.left + col * colWidth + 4, y + 5, {
              width: colWidth - 8, height: rowHeight - 8, ellipsis: true,
            })
        })
        doc.save().strokeColor('#ddd5e8').lineWidth(0.5)
          .moveTo(doc.page.margins.left, y + rowHeight)
          .lineTo(doc.page.width - doc.page.margins.right, y + rowHeight).stroke().restore()
        y += rowHeight
      })
      doc.end()
    } catch (error) { reject(error) }
  })
}
