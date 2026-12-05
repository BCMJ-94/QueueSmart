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

Open `http://localhost:5500`. The API runs on `http://localhost:3001` by default. The SQLite database is created at `backend/data/queuesmart.db` on first start. `backend/data/` and `.env` are in `.gitignore`, so neither is committed. To reset your local data, stop the server and delete the `backend/data/` folder.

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

Notifications and history are written by the queue service itself when someone joins, leaves, is served or removed. There is no public endpoint for creating them (the old demo endpoint `POST /api/activity` has been removed).

### Queue endpoints for the wait alert and "Join instead"

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/queues/me` | Current user's queue entry. Now also includes `suggestion` (see below) |
| GET | `/api/queues/estimates` | Every service with the wait if you joined now (or your own wait where you are queued), and a `suggestion` for each |
| POST | `/api/queues/:serviceId/switch` | "Join instead": leave the current queue and join this one in a single step (201 with the new entry) |

All require a valid bearer token. `switch` returns 409 if you are not in a queue, are already in that queue, or the target is closed, and 404 for an unknown service.

## Smart alert and "Join instead"

- **Alert:** when the people ahead of someone leave, are served, are removed or are moved, their estimated wait drops. The first time it is **10 minutes or less** they get one `wait_alert` notification, for example "Your wait at Clinic is down to about 10 min. Walk-in has about 5 min right now. You can join instead from the Queue Status page." It is sent only once per queue visit (`QueueEntry.alert_sent_at`). Someone who joins with a wait already under 10 minutes is marked silently, because for them it never dropped. The threshold is `SMART_ALERT_MINUTES` in `backend/src/queueService.js`.
- **Suggestion:** the open service (other than your own) with the shortest wait, shown only if it is at least 5 minutes faster than your current wait. It uses the same estimate as everything else, so with `HISTORICAL_WAIT_ESTIMATES=true` it uses the history-based numbers. The response looks like `{ serviceId, serviceName, waiting, estimatedWaitMinutes, savingMinutes }`, or `null` when nothing is worth suggesting.
- **Screens:** the Join Queue and Queue Status screens show the estimate, the suggestion and a **Join instead** button. The page re-reads the queue every 15 seconds and shows a message when a new alert arrives. "Join instead" puts you at the back of the other queue, which is the position the suggested wait assumes.
- An alert or suggestion problem never blocks a join, leave or serve: it is logged and skipped.

## Historical wait-time estimates

By default a person's estimated wait is `position x minutes per person` (the service's configured duration). Set `HISTORICAL_WAIT_ESTIMATES=true` in `backend/.env` to learn the per-person time from how fast each queue has actually moved.

- The pace is measured from the gaps between consecutive serves (`QueueEntry.served_at`), ignoring gaps where the queue was empty or the administrator was away, over the last 30 days. It is blended with the configured duration, so a service with little history stays close to its configured time. Under 3 usable samples it is exactly the old estimate.
- When a weekday + hour has at least 8 samples, those are preferred. Set `WAIT_ESTIMATE_UTC_OFFSET_MINUTES` (for example `-360` for Chicago in winter) if the server's time zone is not the business's.
- `GET /api/queues/me` then also returns `estimateRange` (`[low, high]` minutes, or `null`), `estimateBasis` (`historical` or `default`) and `sampleSize`. `estimatedWaitMinutes` keeps its name.
- Existing databases are upgraded on start-up: `served_at` and `closed_at` are added to `QueueEntry` and served entries are backfilled from `History`.
- To check whether it helps on your data: `cd backend && npm run backtest:wait [database file]`. It replays each served visit and compares the history-based estimate and the old estimate with the real wait. Run it on a copy of the database, since opening a database applies the migration. Queues that are rarely busy produce few usable samples and stay on the configured duration, which is the intended behavior.
