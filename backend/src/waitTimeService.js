// backend/src/waitTimeService.js
//
// Wait-time estimates based on how fast each queue has actually moved.
//
// The old estimate was position * service.duration (the minutes per person an administrator typed
// in). This module replaces the per-person figure with one learned from history and keeps
// everything else the same, so queueService only has to ask: "how long for position N?"
//
// How the per-person time is learned
//   1. Take the entries served in this queue during the last `windowDays` days (at most
//      `maxSamples`), in the order they were served.
//   2. A sample is the gap between two consecutive serves, but only when the second person was
//      already waiting when the first was served (join_time <= previous served_at). Otherwise the
//      queue was empty in between and the gap measures idle time, not service time.
//   3. Gaps that are implausible are dropped: under `minGapMinutes` (double clicks) or over
//      `gapCapFactor` x the configured duration (an administrator stepped away).
//   4. If enough samples share the current weekday + hour, use those; otherwise use all samples
//      of the service. Weekday and hour use the server's local time, or the business's time when
//      `utcOffsetMinutes` is given (cloud servers are often on UTC while the business is not).
//   5. The robust centre is the median. It is blended with the configured duration:
//        w = n / (n + priorWeight)     estimate = w * median + (1 - w) * duration
//      so a handful of samples nudges the estimate and a lot of samples dominates it.
//
// The range is the 25th-75th percentile spread, widened by sqrt(position) because the times of
// several people ahead partly cancel out instead of all being slow at once.
//
// With fewer than `minSamples` usable samples the result is exactly position * duration with
// basis 'default', so a brand-new service behaves as before.
//
//   estimate({ queueId, position, defaultMinutes, at? }) ->
//     { minutes, low, high, basis: 'historical' | 'default', scope, sampleSize }
//   `low`/`high` are null for the default basis. `at` overrides "now" (used by the backtest).

export const DEFAULTS = Object.freeze({
  windowDays: 30,
  maxSamples: 200,
  minSamples: 3,
  minBucketSamples: 8,
  priorWeight: 5,
  gapCapFactor: 3,
  minGapMinutes: 0.1,
})

const MS_PER_MINUTE = 60_000

// Linear-interpolated percentile of an ascending array (q between 0 and 1)
export function percentile(sorted, q) {
  if (sorted.length === 0) return undefined
  const index = (sorted.length - 1) * q
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower)
}

// Reads WAIT_ESTIMATE_UTC_OFFSET_MINUTES: whole minutes from UTC (Chicago in winter is -360).
// Unset or blank means "use the server's own time zone" (undefined). Anything else invalid throws,
// so a typo stops the server at start-up instead of silently shifting every bucket.
export function parseUtcOffsetMinutes(value) {
  if (value === undefined || value === null || String(value).trim() === '') return undefined
  const offset = Number(value)
  if (!Number.isInteger(offset) || offset < -840 || offset > 840) {
    throw new Error('WAIT_ESTIMATE_UTC_OFFSET_MINUTES must be whole minutes between -840 and 840.')
  }
  return offset
}

// "weekday-hour" label; shifted by a fixed UTC offset when one is configured
function bucketOf(date, utcOffsetMinutes) {
  if (utcOffsetMinutes === undefined) return `${date.getDay()}-${date.getHours()}`
  const shifted = new Date(date.getTime() + utcOffsetMinutes * MS_PER_MINUTE)
  return `${shifted.getUTCDay()}-${shifted.getUTCHours()}`
}

export function createWaitTimeService({ db, now = () => new Date(), ...options } = {}) {
  if (!db) throw new TypeError('A database connection is required.')
  const config = { ...DEFAULTS, ...options }

  const recentServes = db.prepare(`
    SELECT join_time, served_at FROM (
      SELECT entry_id, join_time, served_at
      FROM QueueEntry
      WHERE queue_id = ? AND status = 'served' AND served_at IS NOT NULL
        AND served_at >= ? AND served_at <= ?
      ORDER BY served_at DESC, entry_id DESC
      LIMIT ?
    ) ORDER BY served_at ASC
  `)

  // Gaps between consecutive serves (in minutes), each tagged with the weekday-hour it ended in
  function serviceTimeSamples(queueId, defaultMinutes, at) {
    const until = at.toISOString()
    const since = new Date(at.getTime() - config.windowDays * 24 * 60 * MS_PER_MINUTE).toISOString()
    const rows = recentServes.all(queueId, since, until, config.maxSamples + 1)

    const samples = []
    for (let i = 1; i < rows.length; i++) {
      const previousServedAt = Date.parse(rows[i - 1].served_at)
      const servedAt = Date.parse(rows[i].served_at)
      const joinedAt = Date.parse(rows[i].join_time)
      if (joinedAt > previousServedAt) continue                  // queue was empty in between

      const minutes = (servedAt - previousServedAt) / MS_PER_MINUTE
      if (minutes < config.minGapMinutes || minutes > config.gapCapFactor * defaultMinutes) continue
      samples.push({ minutes, bucket: bucketOf(new Date(servedAt), config.utcOffsetMinutes) })
    }
    return samples
  }

  function estimate({ queueId, position, defaultMinutes, at = now() }) {
    const fallback = () => ({
      minutes: position * defaultMinutes, low: null, high: null,
      basis: 'default', scope: 'configured', sampleSize: 0,
    })
    if (queueId === undefined || !(position >= 1) || !(defaultMinutes > 0)) return fallback()

    const all = serviceTimeSamples(queueId, defaultMinutes, at)
    const inBucket = all.filter((sample) => sample.bucket === bucketOf(at, config.utcOffsetMinutes))
    const useBucket = inBucket.length >= config.minBucketSamples
    const samples = useBucket ? inBucket : all
    if (samples.length < config.minSamples) return fallback()

    const sorted = samples.map((sample) => sample.minutes).sort((a, b) => a - b)
    const weight = sorted.length / (sorted.length + config.priorWeight)
    const blend = (value) => weight * value + (1 - weight) * defaultMinutes

    const perPerson = blend(percentile(sorted, 0.5))
    const spreadDown = Math.max(0, perPerson - blend(percentile(sorted, 0.25)))
    const spreadUp = Math.max(0, blend(percentile(sorted, 0.75)) - perPerson)
    const centre = position * perPerson
    const widen = Math.sqrt(position)

    const whole = (value) => Math.max(1, Math.round(value))
    const minutes = whole(centre)
    return {
      minutes,
      low: Math.min(minutes, whole(centre - widen * spreadDown)),
      high: Math.max(minutes, whole(centre + widen * spreadUp)),
      basis: 'historical',
      scope: useBucket ? 'time-of-day' : 'service',
      sampleSize: sorted.length,
    }
  }

  return { estimate }
}
