import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@libsql/client';
import { contentTypeForExt, findVenueMapLink, matchWpMediaForRace, uploadToR2 } from '../scripts/lib/venue_map.mjs';
import { parseArgs, syncCourseMaps } from '../scripts/sync_course_maps.mjs';

const STOCKHOLM_HTML = `
  <a href="https://hyroxdach.com" aria-label="fas|map-marker-alt">DE</a>
  <a class="w-btn" href="https://hyrox.com/wp-content/uploads/2026/12/HYROX_Stockholm_VenueMap_PRINT_2215x1864mm-pre-print-version-1.pdf">
    <span class="w-btn-label">Venue Map</span>
  </a>
  <a href="https://www.westfield.com/en/sweden/mallofscandinavia/maps">map here</a>
`;

describe('venue_map helper', () => {
  it('finds official HYROX VenueMap PDF and ignores mall/icon false positives', () => {
    assert.deepEqual(findVenueMapLink(STOCKHOLM_HTML), {
      url: 'https://hyrox.com/wp-content/uploads/2026/12/HYROX_Stockholm_VenueMap_PRINT_2215x1864mm-pre-print-version-1.pdf',
      kind: 'pdf',
      ext: 'pdf',
      year: 2026,
    });
    assert.equal(contentTypeForExt('pdf'), 'application/pdf');
    assert.equal(contentTypeForExt('png'), 'image/png');
  });

  it('signs R2 PUT request with AWS4-HMAC-SHA256 headers', async () => {
    let seenUrl = '';
    let seenHeaders = null;
    const res = await uploadToR2({
      accountId: 'acc123',
      bucket: 'hyrox-maps',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
      key: 'maps/stockholm-2026.pdf',
      body: Buffer.from('%PDF-1.7'),
      contentType: 'application/pdf',
      now: new Date('2026-12-06T00:00:00Z'),
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenHeaders = init.headers;
        return new Response(null, { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(seenUrl, 'https://acc123.r2.cloudflarestorage.com/hyrox-maps/maps/stockholm-2026.pdf');
    assert.match(seenHeaders.Authorization, /^AWS4-HMAC-SHA256 Credential=test-key\/20261206\/auto\/s3\/aws4_request/);
    assert.equal(seenHeaders['x-amz-date'], '20261206T000000Z');
    assert.equal(seenHeaders['Content-Type'], 'application/pdf');
  });
});

describe('sync_course_maps', () => {
  it('downloads VenueMap, uploads to R2, and updates hyrox_races.course_map_url (and skips in dryRun)', async () => {
    const db = createClient({ url: ':memory:' });
    await db.execute(`
      CREATE TABLE hyrox_races (
        id TEXT PRIMARY KEY,
        name TEXT,
        city TEXT,
        date TEXT,
        event_page_url TEXT,
        course_map_url TEXT,
        updated_at TEXT
      )
    `);
    await db.execute(`
      INSERT INTO hyrox_races (id, name, city, date, event_page_url, course_map_url)
      VALUES ('stockholm-2026', 'HYROX Stockholm', 'Stockholm', date('now', '+5 days'), 'https://hyrox.com/event/stockholm/', NULL)
    `);

    const puts = [];
    const fakeFetch = async (url, init = {}) => {
      if (init.method === 'PUT') {
        puts.push({ url, size: init.body.byteLength });
        return new Response(null, { status: 200 });
      }
      if (url.includes('/event/stockholm/')) {
        return new Response(STOCKHOLM_HTML, { status: 200 });
      }
      if (url.endsWith('.pdf')) {
        return new Response(Buffer.from('%PDF-1.7-stockholm-map'), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const r2Config = {
      accountId: 'acc123',
      bucket: 'hyrox-maps',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
    };

    // Dry run: no R2 PUT, no DB update
    const dry = await syncCourseMaps(db, { dryRun: true, delayMs: 0, fetchImpl: fakeFetch, log: () => {} });
    assert.equal(dry.found, 1);
    assert.equal(dry.uploaded, 0);
    assert.equal(puts.length, 0);

    // Live run: converts PDF -> PNG, uploads to R2 as .png, and updates DB
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const live = await syncCourseMaps(db, {
      dryRun: false,
      delayMs: 0,
      r2Config,
      fetchImpl: fakeFetch,
      pdfToPng: async () => fakePng,
      log: () => {},
    });
    assert.equal(live.found, 1);
    assert.equal(live.uploaded, 1);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].url, 'https://acc123.r2.cloudflarestorage.com/hyrox-maps/maps/stockholm-2026.png');
    assert.equal(puts[0].size, fakePng.byteLength);

    const row = (await db.execute(`SELECT course_map_url FROM hyrox_races WHERE id = 'stockholm-2026'`)).rows[0];
    assert.equal(row.course_map_url, 'https://api.hyroxresultsapi.com/maps/stockholm-2026.png');

    assert.deepEqual(parseArgs(['--race', 'stockholm-2026', '--dry-run', '--all-missing', '--force']), {
      raceId: 'stockholm-2026',
      allMissing: true,
      force: true,
      dryRun: true,
    });
  });

  it('matchWpMediaForRace strictly separates Youngstars, matches city aliases, and enforces date proximity', () => {
    const media = [
      {
        url: 'https://hyrox.com/wp-content/uploads/2026/11/HYROX_Dubai_VenueMap_PRINT_2215x1864mm-1.pdf',
        ext: 'pdf',
        kind: 'pdf',
        date: '2026-11-23',
        filename: 'HYROX_Dubai_VenueMap_PRINT_2215x1864mm-1.pdf',
        year: 2026,
      },
      {
        url: 'https://hyrox.com/wp-content/uploads/2026/11/HYS-VenueMap-Utrecht.pdf',
        ext: 'pdf',
        kind: 'pdf',
        date: '2026-11-29',
        filename: 'HYS-VenueMap-Utrecht.pdf',
        year: 2026,
      },
    ];

    // Dubai 2026 matches Dubai Nov 2026 PDF
    assert.equal(
      matchWpMediaForRace({ id: 'dubai-2026', name: 'HYROX Dubai', city: 'Dubai', date: '2026-11-27' }, media)?.filename,
      'HYROX_Dubai_VenueMap_PRINT_2215x1864mm-1.pdf',
    );
    // Dubai 2024 does NOT match 2026 PDF (outside date window)
    assert.equal(
      matchWpMediaForRace({ id: 'dubai-2024', name: 'HYROX Dubai', city: 'Dubai', date: '2024-11-27' }, media),
      null,
    );
    // Regular Utrecht does NOT match HYS (Youngstars) PDF
    assert.equal(
      matchWpMediaForRace({ id: 'utrecht-2026', name: 'HYROX Utrecht', city: 'Utrecht', date: '2026-11-26' }, media),
      null,
    );
    // Youngstars Utrecht DOES match HYS PDF
    assert.equal(
      matchWpMediaForRace({ id: 'utrecht-youngstars-2026', name: 'HYROX Youngstars Utrecht', city: 'Utrecht', date: '2026-11-28' }, media)?.filename,
      'HYS-VenueMap-Utrecht.pdf',
    );
  });
});
