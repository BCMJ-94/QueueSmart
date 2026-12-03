import { Router } from 'express'
import { requireAdministrator } from './authMiddleware.js'
import { ReportError, toCsv } from './reportService.js'
import {generateReportPdf} from "./reportPdf.js";

// Reporting module routes. Administrators only.
//
//   GET /api/reports/users      users and their queue participation history
//   GET /api/reports/services   service details and queue activity
//   GET /api/reports/stats      queue usage statistics
//
// Optional query filters: from=YYYY-MM-DD, to=YYYY-MM-DD, serviceId=<id>
// Add format=csv to download the report as a CSV file instead of JSON.

export function createReportRoutes({ reportService, requireAuth }) {
  const router = Router()
  router.use(requireAuth, requireAdministrator)

  router.get('/:type', async(request, response) => {
    const { format = 'json', ...filters } = request.query
    if (format !== 'json' && format !== 'csv' && format !== 'pdf') {
      throw new ReportError(400, 'Check the report filters and try again.', { format: 'Format must be json, csv or pdf.' })
    }

    const report = reportService.generate(request.params.type, filters)

    if (format === 'csv') {
      const day = report.generatedAt.slice(0, 10)
      response.set('Content-Type', 'text/csv; charset=utf-8')
      response.set('Content-Disposition', `attachment; filename="queuesmart-${report.type}-report-${day}.csv"`)
      return response.send(toCsv(report))
    }

     if (format === 'pdf') {
      const pdf = await generateReportPdf(report)

      const day = report.generatedAt.slice(0, 10)

      response.set('Content-Type', 'application/pdf')
      response.set(
        'Content-Disposition',
        `attachment; filename="queuesmart-${report.type}-report-${day}.pdf"`
      )

      return response.send(pdf)
    }

    return response.json({ report })
  })

  return router
}
