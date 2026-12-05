# QueueSmart backend

Express API backed by SQLite (`node:sqlite`, Node.js 22.13+). Accounts, services, queues, notifications, and history are persisted in `data/queuesmart.db`. Session tokens are process-local.

## Run

```bash
npm ci
cp .env.example .env
# Configure ADMIN_EMAIL and ADMIN_PASSWORD
npm run dev
```

The API listens on `http://localhost:3001`. `.env`, `data/` (the SQLite database) and `node_modules/` are in the repository's `.gitignore`; do not commit them.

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

The browser loads these endpoints when opening the notification panel or History view. Notifications and history are created by the queue service (join, leave, serve, remove, the smart alert); there is no HTTP endpoint for creating them.

## Smart alert and "Join instead"

`queueService` sends a one-time `wait_alert` notification when a waiting person's estimated wait drops to 10 minutes or less (`SMART_ALERT_MINUTES`; the once-only flag is `QueueEntry.alert_sent_at`, added to existing databases by `migrate()`). `GET /api/queues/me` and `GET /api/queues/estimates` include a `suggestion` for an open service that is at least 5 minutes faster, and `POST /api/queues/:serviceId/switch` leaves the current queue and joins another in one transaction. `createQueueService` takes an optional `listServices()` for suggestions; without it nothing changes from before. Tests: `test/smartAlert.test.js` (service), `test/smartAlertFrontend.test.js` (page), and the HTTP cases at the end of `test/queueApi.test.js`.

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

## Admin reports, PDF export, and demo data (Member 2)

The admin Reports page is available in the frontend navigation after an administrator signs in. It supports Users, Services, and Statistics reports, with optional start date, end date, and service filters.

Report endpoints (administrator authentication required):

- `GET /api/reports/users?from=YYYY-MM-DD&to=YYYY-MM-DD&serviceId=<id>`
- `GET /api/reports/services?...`
- `GET /api/reports/stats?...`
- Add `format=csv` or `format=pdf` to download an export. The default is JSON.

PDF generation uses PDFKit and is shared by all three report types through `src/reportPdf.js`.

### Install and seed demo data

From the `backend` directory:

```bash
npm install
npm run seed
npm test
```

`npm run seed` inserts demo-only users, services, queue entries, and matching History rows. It can be run more than once; it replaces its own `demo-*` records and leaves unrelated records alone.

Demo sign-in accounts:

- Administrator: `admin.demo@queuesmart.test` / `DemoAdmin123!`
- User: `ava.demo@queuesmart.test` / `DemoUser123!`

These credentials are for local coursework demonstrations only. Do not use them in a deployed environment.

The seed script fills `QueueEntry.served_at` (served visits) and `QueueEntry.closed_at` (served and left visits) so the historical wait estimates have data to learn from.

### PDF screenshot for the assignment document

1. Start the backend and frontend, then sign in with the demo administrator account.
2. Open **Reports**, select **Services report**, and click **Download PDF**.
3. Open the downloaded PDF and take a screenshot showing the report title, filters, and table.
4. Add that screenshot to the Word document's report example section.

### Tests added

- `test/reportPdf.test.js` checks that the PDF generator returns a PDF buffer.
- `test/seed.test.js` checks demo data counts, history, waiting entries, and repeatability.
- `test/report.test.js` includes an admin PDF download integration test.
