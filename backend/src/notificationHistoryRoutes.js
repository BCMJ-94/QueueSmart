import { Router } from 'express'

export function createNotificationHistoryRoutes({ notificationService, historyService, requireAuth }) {
  const router = Router()

  // Authentication is attached to each real endpoint so unknown routes can still return 404.
  router.get('/notifications', requireAuth, (req, res) => {
    const notifications = notificationService.list(req.user.id)
    res.json({ notifications, unreadCount: notifications.filter((item) => !item.read).length })
  })
  router.patch('/notifications/read-all', requireAuth, (req, res) => {
    const notifications = notificationService.markAllRead(req.user.id)
    res.json({ notifications, unreadCount: 0 })
  })
  router.patch('/notifications/:id/read', requireAuth, (req, res) => {
    const notification = notificationService.markRead(req.user.id, req.params.id)
    if (!notification) return res.status(404).json({ message: 'Notification not found.' })
    return res.json({ notification })
  })
  router.get('/history', requireAuth, (req, res) => res.json({ history: historyService.list(req.user.id) }))

  return router
}
