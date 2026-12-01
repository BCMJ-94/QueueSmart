# QueueSmart backend

Express API backed by SQLite (`node:sqlite`, Node.js 22.13+). Accounts, services, notifications, and history are persisted in `data/queuesmart.db`. Session tokens and the active in-memory queue are process-local.

## Run

```bash
npm ci
cp .env.example .env
# Configure ADMIN_EMAIL and ADMIN_PASSWORD
npm run dev
```

The API listens on `http://localhost:3001`. Keep `.env`, `data/`, and `node_modules/` out of Git.

## Tests

```bash
npm test
npm run test:coverage
```

Notification/history tests create temporary databases. They verify notification ownership, sent/viewed state, history ownership, and persistence after database close/reopen.

## Notifications and history

`Notification` stores `user_id`, `type`, `message`, optional `service_id`, `status` (`sent` or `viewed`), and `created_at`. `History` stores `user_id`, optional service reference/name, `outcome`, and `occurred_at`. The service layer in `src/notificationService.js` and `src/historyService.js` accepts the shared SQLite connection.

Routes are authenticated and derive ownership from `request.user.id`:
- `GET /api/notifications`
- `PATCH /api/notifications/:id/read`
- `PATCH /api/notifications/read-all`
- `GET /api/history`

The browser loads these endpoints when opening the notification panel or History view.

## Reports (administrators only)

`src/reportService.js` builds three reports from the database, and `src/reportRoutes.js` serves them.
Normal users get `403`, and requests without a login get `401`.

| Method | Endpoint | Report |
|---|---|---|
| GET | `/api/reports/users` | Every user with their queue participation history and totals (joined, served, left, removed) |
| GET | `/api/reports/services` | Every service's details with its queue activity (joined, served, canceled, waiting, average wait) |
| GET | `/api/reports/stats` | Queue usage statistics: people served, average and longest wait, busiest service, joins per day |

Optional query filters: `from=YYYY-MM-DD`, `to=YYYY-MM-DD` (both days included) and `serviceId=<id>`.
Bad filters return `400 { message, errors }`. Add `format=csv` to download the report as a CSV file,
for example `GET /api/reports/stats?from=2026-11-16&to=2026-11-27&format=csv`.

Wait time is measured from when a person joined the queue (`QueueEntry.join_time`) to their `Served` row in `History`.
