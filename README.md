# QueueSmart — COSC 4353 Project

QueueSmart is a queue-management web application with user registration/login, administrator service management, queue operations, notifications, and user queue history.

## Run locally

Requirements: Node.js 22.13+ (Node's built-in `node:sqlite` is used).

```bash
cd backend
npm ci
cp .env.example .env
# Set ADMIN_EMAIL and ADMIN_PASSWORD in backend/.env
npm run dev
```

In another terminal:

```bash
cd frontend
npx serve -l 5500
```

Open `http://localhost:5500`. The API runs on `http://localhost:3001` by default. The SQLite database is created at `backend/data/queuesmart.db`; do not commit the database or `.env` file.

## Tests and coverage

```bash
cd backend
npm test
npm run test:coverage
```

The notification/history tests use temporary SQLite databases and verify user isolation, read/viewed status, and persistence after closing and reopening the database.

## API endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/notifications` | List current user's notifications and unread count |
| PATCH | `/api/notifications/:id/read` | Mark one notification as viewed |
| PATCH | `/api/notifications/read-all` | Mark all current user's notifications as viewed |
| GET | `/api/history` | List current user's queue history |

All four endpoints require a valid bearer token. Never accept a `user_id` from the browser to determine ownership; the API uses the authenticated user's ID.

## Historical wait-time estimates

By default a person's estimated wait is `position x minutes per person` (the service's configured duration). Set `HISTORICAL_WAIT_ESTIMATES=true` in `backend/.env` to learn the per-person time from how fast each queue has actually moved.

- The pace is measured from the gaps between consecutive serves (`QueueEntry.served_at`), ignoring gaps where the queue was empty or the administrator was away, over the last 30 days. It is blended with the configured duration, so a service with little history stays close to its configured time. Under 3 usable samples it is exactly the old estimate.
- When a weekday + hour has at least 8 samples, those are preferred. Set `WAIT_ESTIMATE_UTC_OFFSET_MINUTES` (for example `-360` for Chicago in winter) if the server's time zone is not the business's.
- `GET /api/queues/me` then also returns `estimateRange` (`[low, high]` minutes, or `null`), `estimateBasis` (`historical` or `default`) and `sampleSize`. `estimatedWaitMinutes` keeps its name.
- Existing databases are upgraded on start-up: `served_at` and `closed_at` are added to `QueueEntry` and served entries are backfilled from `History`.
- To check whether it helps on your data: `cd backend && npm run backtest:wait [database file]`. It replays each served visit and compares the history-based estimate and the old estimate with the real wait. Run it on a copy of the database, since opening a database applies the migration. Queues that are rarely busy produce few usable samples and stay on the configured duration, which is the intended behavior.
