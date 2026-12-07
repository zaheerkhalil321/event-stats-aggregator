#!/usr/bin/env node
/**
 * Daily course-map archiver:
 * Checks upcoming/live/recent races on hyrox.com (via hyrox_races.event_page_url),
 * locates official VenueMap/CourseMap PDFs or images, downloads them, uploads them
 * to Cloudflare R2 under `maps/<race-id>.<ext>`, and saves the permanent public API URL
 * (`https://api.hyroxresultsapi.com/maps/<race-id>.<ext>`) into `hyrox_races.course_map_url`.
 *
 * Usage:
 *   node scripts/sync_course_maps.mjs                  # upcoming/live/recent races (-7d..+45d) missing R2 maps
 *   node scripts/sync_course_maps.mjs --all-missing    # all races with event_page_url and no map
 *   node scripts/sync_course_maps.mjs --race stockholm-2026
 *   node scripts/sync_course_maps.mjs --force          # re-check even if course_map_url already set
 *   node scripts/sync_course_maps.mjs --dry-run        # discover only, no R2 upload or DB writes
 */
import 'dotenv/config';
import { createClient } from '@libsql/client';
import { reconnectingClient } from './lib/db_retry.mjs';
import {
  contentTypeForExt,
  convertPdfToPng,
  fetchWpMediaVenueMaps,
  findVenueMapLink,
  matchWpMediaForRace,
  uploadToR2,
} from './lib/venue_map.mjs';

const PUBLIC_MAP_BASE = (process.env.PUBLIC_API_URL || 'https://api.hyroxresultsapi.com').replace(/\/+$/, '');
const USER_AGENT = 'HYROXResultsAPI/1.0 (+https://hyroxresultsapi.com; course-map-sync)';
const RACE_SLUG_RE = /^[a-z0-9-]+$/;
const MAX_MAP_BYTES = 25 * 1024 * 1024; // 25 MB safety cap
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv = process.argv.slice(2)) {
  const get = (flag) => {
    const i = argv.indexOf(flag);
    return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
  };
  return {
    raceId: get('--race'),
    allMissing: argv.includes('--all-missing'),
    force: argv.includes('--force'),
    dryRun: argv.includes('--dry-run'),
  };
}

export async function syncCourseMaps(
  db,
  {
    raceId = null,
    allMissing = false,
    force = false,
    dryRun = false,
    delayMs = 400,
    r2Config = null,
    fetchImpl = fetch,
    pdfToPng = convertPdfToPng,
    wpMedia = null,
    log = console.log,
  } = {},
) {
  let rows;
  if (raceId) {
    const res = await db.execute({
      sql: `SELECT id, name, city, date, event_page_url, course_map_url FROM hyrox_races WHERE id = ?`,
      args: [String(raceId).trim()],
    });
    rows = res.rows ?? [];
  } else if (allMissing) {
    const res = await db.execute(
      `SELECT id, name, city, date, event_page_url, course_map_url
       FROM hyrox_races
       WHERE (course_map_url IS NULL OR course_map_url = '' OR LOWER(course_map_url) LIKE '%.pdf')
       ORDER BY date DESC`,
    );
    rows = res.rows ?? [];
  } else {
    const res = await db.execute(
      `SELECT id, name, city, date, event_page_url, course_map_url
       FROM hyrox_races
       WHERE date >= date('now', '-7 days')
         AND date <= date('now', '+45 days')
       ORDER BY date ASC`,
    );
    rows = res.rows ?? [];
  }

  let wpMediaCache = wpMedia;
  const getWpMedia = async () => {
    if (wpMediaCache !== null) return wpMediaCache;
    try {
      wpMediaCache = await fetchWpMediaVenueMaps({ fetchImpl, userAgent: USER_AGENT });
      log(`📚 Loaded ${wpMediaCache.length} VenueMap/CourseMap entries from hyrox.com WP Media Library`);
    } catch (err) {
      log(`⚠️  WP Media Library load failed: ${err?.message || err}`);
      wpMediaCache = [];
    }
    return wpMediaCache;
  };

  let checked = 0;
  let found = 0;
  let uploaded = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < rows.length; i++) {
    const race = rows[i];
    const id = String(race.id ?? '').trim();
    const pageUrl = String(race.event_page_url ?? '').trim();
    const existingUrl = String(race.course_map_url ?? '').trim();

    if (!RACE_SLUG_RE.test(id)) {
      skipped++;
      continue;
    }
    if (!force && existingUrl.startsWith(`${PUBLIC_MAP_BASE}/maps/`) && !existingUrl.toLowerCase().endsWith('.pdf')) {
      skipped++;
      continue;
    }

    checked++;
    try {
      let map = null;
      let source = 'event-page';

      if (pageUrl) {
        const pageRes = await fetchImpl(pageUrl, {
          headers: { 'User-Agent': USER_AGENT },
          redirect: 'follow',
        });
        if (pageRes.ok) {
          const html = await pageRes.text();
          map = findVenueMapLink(html);
        }
      }

      if (!map) {
        const media = await getWpMedia();
        map = matchWpMediaForRace(race, media);
        if (map) source = 'wp-media';
      }

      if (!map) {
        log(`–  ${id}: no venue/course map found`);
        continue;
      }

      found++;
      const outExt = map.ext === 'pdf' ? 'png' : map.ext;
      const filename = `${id}.${outExt}`;
      const r2Key = `maps/${filename}`;
      const publicUrl = `${PUBLIC_MAP_BASE}/maps/${filename}`;

      if (dryRun) {
        log(`🔍 [dry-run] ${id} (${source}): found ${map.kind} (${map.year ?? 'year?'}) -> ${map.url} => would save as ${r2Key}`);
        continue;
      }

      if (!r2Config) {
        throw new Error('Missing R2 credentials');
      }

      const fileRes = await fetchImpl(map.url, {
        headers: { 'User-Agent': USER_AGENT },
        redirect: 'follow',
      });
      if (!fileRes.ok) {
        throw new Error(`Map download failed (HTTP ${fileRes.status})`);
      }
      let buf = Buffer.from(await fileRes.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_MAP_BYTES) {
        throw new Error(`Unexpected map file size: ${buf.byteLength} bytes`);
      }

      if (map.ext === 'pdf') {
        buf = await pdfToPng(buf);
      }

      await uploadToR2({
        ...r2Config,
        key: r2Key,
        body: buf,
        contentType: contentTypeForExt(outExt),
        fetchImpl,
      });

      await db.execute({
        sql: 'UPDATE hyrox_races SET course_map_url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        args: [publicUrl, id],
      });

      uploaded++;
      log(`✅ ${id}: archived ${map.kind} (${(buf.byteLength / 1024).toFixed(0)} KB) -> ${publicUrl}`);
    } catch (err) {
      failed++;
      log(`⚠️  ${id}: ${err?.message || err}`);
    }

    if (delayMs > 0 && i + 1 < rows.length) await sleep(delayMs);
  }

  log(`\nSummary (${dryRun ? 'dry-run' : 'live'}): checked=${checked}, found=${found}, uploaded=${uploaded}, skipped=${skipped}, failed=${failed}`);
  return { checked, found, uploaded, skipped, failed };
}

async function main() {
  const opts = parseArgs();
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    console.error('❌ Missing TURSO_DATABASE_URL in environment.');
    process.exit(1);
  }

  const r2Config =
    process.env.R2_ACCOUNT_ID && process.env.R2_BUCKET && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY
      ? {
          accountId: process.env.R2_ACCOUNT_ID.trim(),
          bucket: process.env.R2_BUCKET.trim(),
          accessKeyId: process.env.R2_ACCESS_KEY_ID.trim(),
          secretAccessKey: process.env.R2_SECRET_ACCESS_KEY.trim(),
        }
      : null;

  if (!opts.dryRun && !r2Config) {
    console.error('❌ Missing R2 credentials (R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY).');
    process.exit(1);
  }

  const db = reconnectingClient(() => createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN }));
  await syncCourseMaps(db, { ...opts, r2Config });
}

if (process.argv[1] && process.argv[1].endsWith('sync_course_maps.mjs')) {
  main().catch((err) => {
    console.error('❌ sync_course_maps failed:', err?.message || err);
    process.exit(1);
  });
}
