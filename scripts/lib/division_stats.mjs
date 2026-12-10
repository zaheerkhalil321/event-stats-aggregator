// Pure helpers for the precomputed division stats (table division_stats).
// The API (hyrox-results-api) reads the rows these helpers build, so the maths here must give
// exactly the numbers the API used to compute live:
//  - percentile: COUNT(*) of the division, and how many rows have total_time < 'HH:MM:SS'
//    (string compare; only zero-padded HH:MM:SS strings can be smaller)
//  - division stats: calculatePercentile() over every parsed time > 0 (hyrox-results-api/src/lib/utils.ts)

export const STATIONS = [
  'skierg', 'sled_push', 'sled_pull', 'burpee_jumps', 'rowing',
  'farmers_carry', 'sandbag_lunges', 'wall_balls', 'roxzone',
];

const HHMMSS = /^\d\d:[0-5]\d:[0-5]\d$/;

/** Same parser as the API's timeToSeconds (utils.ts). */
export function timeToSeconds(timeStr) {
  if (!timeStr) return 0;
  const parts = String(timeStr).trim().split(':').map((p) => parseFloat(p));
  if (parts.some(Number.isNaN)) return 0;
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
  return 0;
}

/** Same as the API's calculatePercentile(), but over a histogram instead of a sorted array. */
export function percentileFromHist(hist, percentile) {
  const n = histCount(hist);
  if (n === 0) return 0;
  const sorted = sortedEntries(hist);
  const at = (i) => valueAt(sorted, i);
  if (n === 1) return at(0);
  const index = (percentile / 100) * (n - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  return Math.round(at(lower) * (1 - weight) + at(upper) * weight);
}

function histCount(hist) {
  let n = 0;
  for (const c of hist.values()) n += c;
  return n;
}

function sortedEntries(hist) {
  return [...hist.entries()].sort((a, b) => a[0] - b[0]);
}

// Value at position i (0-based) of the expanded sorted list.
function valueAt(sorted, i) {
  let seen = 0;
  for (const [v, c] of sorted) {
    seen += c;
    if (i < seen) return v;
  }
  return sorted[sorted.length - 1][0];
}

export function newDivisionAcc() {
  return {
    rowsTotal: 0,
    pct: new Map(), // seconds -> count, only zero-padded HH:MM:SS total times (percentile)
    total: new Map(), // seconds -> count, every total time that parses > 0 (division stats)
    stations: Object.fromEntries(STATIONS.map((k) => [k, new Map()])),
  };
}

const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);

/**
 * Add one result row ({ total_time, disqual_reason, skierg, ... }) to a division accumulator.
 * A disqualified result counts as a row but its times are left out: a DSQ time (often a short
 * course) would pull the percentiles and station medians down.
 */
export function addRow(acc, row) {
  acc.rowsTotal += 1;
  if (row.disqual_reason != null && String(row.disqual_reason).trim() !== '') return;
  const t = row.total_time == null ? '' : String(row.total_time);
  if (t !== '' && HHMMSS.test(t)) bump(acc.pct, timeToSeconds(t));
  const sec = timeToSeconds(t);
  if (sec > 0) bump(acc.total, sec);
  for (const k of STATIONS) {
    const v = row[k];
    if (v) {
      const s = timeToSeconds(String(v));
      if (s > 0) bump(acc.stations[k], s);
    }
  }
}

/** Cumulative table for "how many are faster than t": { s: [sec...], c: [count with time <= sec] }. */
export function cumulative(hist) {
  const sorted = sortedEntries(hist);
  const s = [];
  const c = [];
  let run = 0;
  for (const [v, n] of sorted) {
    run += n;
    s.push(v);
    c.push(run);
  }
  return { s, c };
}

/** Rows with time strictly below `seconds`, from a cumulative table (binary search). */
export function fasterThan(cum, seconds) {
  let lo = 0;
  let hi = cum.s.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cum.s[mid] < seconds) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best === -1 ? 0 : cum.c[best];
}

/** One division_stats row from an accumulator. */
export function divisionRow(division, acc) {
  const p = (q) => percentileFromHist(acc.total, q);
  const stationMedians = {};
  const stationSamples = {};
  for (const k of STATIONS) {
    stationMedians[k] = percentileFromHist(acc.stations[k], 50);
    stationSamples[k] = histCount(acc.stations[k]);
  }
  return {
    division,
    rows_total: acc.rowsTotal,
    valid_total: histCount(acc.total),
    pct_cumulative: JSON.stringify(cumulative(acc.pct)),
    p10: p(10),
    p25: p(25),
    p50: p(50),
    p75: p(75),
    p90: p(90),
    station_medians: JSON.stringify(stationMedians),
    station_samples: JSON.stringify(stationSamples),
  };
}

export const DIVISION_STATS_DDL = [
  `CREATE TABLE IF NOT EXISTS division_stats (
    division TEXT PRIMARY KEY,
    rows_total INTEGER NOT NULL,
    valid_total INTEGER NOT NULL,
    pct_cumulative TEXT NOT NULL,
    p10 INTEGER, p25 INTEGER, p50 INTEGER, p75 INTEGER, p90 INTEGER,
    station_medians TEXT NOT NULL,
    station_samples TEXT NOT NULL,
    computed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS stats_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];
