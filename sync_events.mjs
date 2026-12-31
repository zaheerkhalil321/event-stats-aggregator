#!/usr/bin/env node
/**
 * scripts/sync_hyrox.mjs â€” RoxDay Full HYROX Data Pipeline (Playwright Edition)
 * =================================================================================
 * Uses a real headless browser (Playwright/Chromium) to scrape results.hyrox.com.
 * This bypasses Cloudflare/bot protection and handles JavaScript-rendered content.
 *
 * Scrapes:
 *   â€¢ All completed seasons (S6=24/25, S7=25/26, S8=26/27)
 *   â€¢ All 7 divisions per race (PRO MEN/WOMEN, MEN/WOMEN, DOUBLES MEN/WOMEN, RELAY)
 *   â€¢ Top 200 athletes per division (paginated: 2 pages Ã— 100)
 *   â€¢ Full 17-split station times for top 50 athletes per division
 *
 * Usage:
 *   node scripts/sync_hyrox.mjs --test              # dry-run, no DB writes
 *   node scripts/sync_hyrox.mjs --season season-7   # one season only
 *   SUPABASE_ACCESS_TOKEN=xxx node scripts/sync_hyrox.mjs
 *
 * Requirements:
 *   npm install --save-dev playwright
 *   npx playwright install chromium
 */

import dotenv from 'dotenv';
import { chromium } from 'playwright';
import { createClient } from '@libsql/client';
import * as fs from 'fs';
import { readFileSync, existsSync } from 'fs';
import { syncOfficialCalendar } from './sync_calendar.mjs';
import { citySlug, pickRaceId } from './scripts/lib/race_slug.mjs';
import { clockTime } from './scripts/lib/clock_time.mjs';
import { upsertRaceCodes } from './scripts/lib/race_codes.mjs';
import { refreshRaceDivisionCounts } from './scripts/lib/race_division_counts.mjs';
import { prepareListResults } from './scripts/lib/extra_results.mjs';

dotenv.config();

// ─────────────────────────────────────────────────────────────────────────────
// Config & Database Credentials
// ─────────────────────────────────────────────────────────────────────────────
const TURSO_URL = process.env.TURSO_DATABASE_URL;
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN;
const PROJECT_REF = process.env.SUPABASE_PROJECT_REF;
const TOKEN = process.env.SUPABASE_ACCESS_TOKEN;

const turso = (TURSO_URL && TURSO_TOKEN) ? createClient({ url: TURSO_URL, authToken: TURSO_TOKEN }) : null;

const IS_TEST = process.argv.includes('--test') || process.argv.includes('--dry-run');
const IS_DRY_RUN = IS_TEST;
const FORCE_RESYNC = process.argv.includes('--force'); // Ignored now, we always resync
const getArg = (name) => {
  const eqArg = process.argv.find(arg => arg.startsWith(`--${name}=`));
  if (eqArg) return eqArg.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return null;
};

const ATHLETE_LIMIT_ARG = getArg('limit');
const ATHLETE_LIMIT = ATHLETE_LIMIT_ARG ? parseInt(ATHLETE_LIMIT_ARG, 10) : null;

const FORCE_SEASON = getArg('season');
const FORCE_RACE = getArg('race');
const FORCE_DIV = getArg('division');

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// HYROX Seasons to sync
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const SEASONS = [
  // Older seasons are only synced when asked for with --season (to import a missing race).
  { slug: 'season-5', label: '22/23', onlyWhenForced: true },
  { slug: 'season-6', label: '23/24', onlyWhenForced: true },
  { slug: 'season-7', label: '24/25' },
  { slug: 'season-8', label: '25/26' },
  { slug: 'season-9', label: '26/27' },
];

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// All 7 divisions (gender correctly mapped)
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const DIVISIONS = [
  { label: 'HYROX PRO MEN', sex: 'M', gender: 'M', event: 'HYROX PRO' },
  { label: 'HYROX PRO WOMEN', sex: 'W', gender: 'F', event: 'HYROX PRO' },
  { label: 'HYROX MEN', sex: 'M', gender: 'M', event: 'HYROX' },
  { label: 'HYROX WOMEN', sex: 'W', gender: 'F', event: 'HYROX' },
  { label: 'HYROX PRO DOUBLES MEN', sex: 'M', gender: 'M', event: 'HYROX PRO DOUBLES' },
  { label: 'HYROX PRO DOUBLES WOMEN', sex: 'W', gender: 'F', event: 'HYROX PRO DOUBLES' },
  { label: 'HYROX DOUBLES MEN', sex: 'M', gender: 'M', event: 'HYROX DOUBLES' },
  { label: 'HYROX DOUBLES WOMEN', sex: 'W', gender: 'F', event: 'HYROX DOUBLES' },
  { label: 'HYROX DOUBLES MIXED', sex: 'X', gender: 'X', event: 'HYROX DOUBLES' },
  { label: 'HYROX TEAM RELAY MEN', sex: 'M', gender: 'M', event: 'HYROX TEAM RELAY' },
  { label: 'HYROX TEAM RELAY WOMEN', sex: 'W', gender: 'F', event: 'HYROX TEAM RELAY' },
  { label: 'HYROX TEAM RELAY MIXED', sex: 'X', gender: 'X', event: 'HYROX TEAM RELAY' },
  { label: 'HYROX ADAPTIVE MEN', sex: 'M', gender: 'M', event: 'HYROX ADAPTIVE' },
  { label: 'HYROX ADAPTIVE WOMEN', sex: 'W', gender: 'F', event: 'HYROX ADAPTIVE' },
  { label: 'HYROX CORPORATE RELAY MEN', sex: 'M', gender: 'M', event: 'HYROX CORPORATE RELAY' },
  { label: 'HYROX CORPORATE RELAY WOMEN', sex: 'W', gender: 'F', event: 'HYROX CORPORATE RELAY' },
  { label: 'HYROX CORPORATE RELAY MIXED', sex: 'X', gender: 'X', event: 'HYROX CORPORATE RELAY' },
  { label: 'HYROX ELITE 15 MEN', sex: 'M', gender: 'M', event: 'HYROX ELITE 15' },
  { label: 'HYROX ELITE 15 WOMEN', sex: 'W', gender: 'F', event: 'HYROX ELITE 15' },
  { label: 'HYROX ELITE 15 DOUBLES MEN', sex: 'M', gender: 'M', event: 'HYROX ELITE 15 DOUBLES' },
  { label: 'HYROX ELITE 15 DOUBLES WOMEN', sex: 'W', gender: 'F', event: 'HYROX ELITE 15 DOUBLES' },
  { label: 'HYROX ELITE MEN', sex: 'M', gender: 'M', event: 'HYROX ELITE' },
  { label: 'HYROX ELITE WOMEN', sex: 'W', gender: 'F', event: 'HYROX ELITE' },
];

const MAX_PAGES = 5000;             // Hard safety cap: 5000 pages x 100 = 500,000 athletes max
const splitsLimitArg = process.argv.find(arg => arg.startsWith('--splits='))?.split('=')[1]
                       || (process.argv.includes('--splits') ? process.argv[process.argv.indexOf('--splits') + 1] : null);
const DEEP_SPLITS_LIMIT = splitsLimitArg ? (splitsLimitArg === 'all' || splitsLimitArg === 'Infinity' ? Infinity : parseInt(splitsLimitArg, 10)) : 50;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Banner
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
console.log('='.repeat(68));
console.log('  🏃 HYROX Full Data Pipeline — RoxDay (Playwright Edition)');
console.log(`  🕒 Started: ${new Date().toISOString()}`);
console.log(`  🎯 Mode: ${IS_TEST ? 'DRY-RUN (no DB writes)' : (turso ? 'LIVE → Turso Cloud ⚡' : 'LIVE → Supabase')}`);
if (FORCE_SEASON) console.log(`  📅 Season: ${FORCE_SEASON}`);
console.log('='.repeat(68) + '\n');

if (!IS_TEST && !turso && (!PROJECT_REF || !TOKEN)) {
  console.error('❌ Missing TURSO_DATABASE_URL or SUPABASE credentials in .env');
  process.exit(1);
}

// ─────────────────────────────────────────────────────────────────────────────
// Database Query Runner (Turso Cloud primary, with Supabase fallback)
// ─────────────────────────────────────────────────────────────────────────────
async function runQuery(sql, retries = 3, delayMs = 1500) {
  const isSelect = sql.trim().toUpperCase().startsWith('SELECT');
  if (IS_TEST && !isSelect) return [{ count: 0 }];

  // ⚡ 1. Primary: Turso Cloud Execution
  if (turso) {
    const cleanSql = sql
      .replace(/::text/gi, '')
      .replace(/::date/gi, '')
      .replace(/::timestamptz/gi, '')
      .replace(/\bGREATEST\b/gi, 'MAX')
      .replace(/\bTRUNCATE\s+TABLE\s+([a-zA-Z0-9_]+)/gi, 'DELETE FROM $1')
      .replace(/\bNOW\(\)/gi, 'CURRENT_TIMESTAMP')
      .replace(/\bON CONFLICT \(race_id, full_name, division\)/gi, 'ON CONFLICT (race_id, full_name COLLATE NOCASE, division)');

    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await turso.execute(cleanSql);
        return res.rows;
      } catch (err) {
        if (attempt < retries) {
          await sleep(delayMs);
          delayMs *= 2;
          continue;
        }
        throw new Error(`Turso error: ${err.message}`);
      }
    }
  }

  // 2. Fallback: Supabase SQL API
  if (TOKEN && PROJECT_REF) {
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const res = await fetch(
          `https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`,
          {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: sql }),
          },
        );
        if (res.status === 429 || res.status >= 500) {
          const errorText = await res.text().catch(() => '');
          console.warn(`   ⚠️ Supabase rate-limit/server (${res.status}) on attempt ${attempt}/${retries}. Retrying in ${delayMs}ms...`);
          if (attempt < retries) {
            await sleep(delayMs);
            delayMs *= 2;
            continue;
          }
          throw new Error(`Supabase (${res.status}): ${errorText.slice(0, 300)}`);
        }
        if (!res.ok) throw new Error(`Supabase (${res.status}): ${(await res.text()).slice(0, 300)}`);
        return res.json();
      } catch (err) {
        if (attempt < retries && (err.message.includes('429') || err.message.includes('fetch failed'))) {
          console.warn(`   ⚠️ Supabase connection error: ${err.message}. Retrying in ${delayMs}ms...`);
          await sleep(delayMs);
          delayMs *= 2;
          continue;
        }
        throw err;
      }
    }
  }

  throw new Error('No database connection available (neither Turso nor Supabase).');
}

// ─────────────────────────────────────────────────────────────────────────────
// Base URL for a season
// ─────────────────────────────────────────────────────────────────────────────
function seasonBaseUrl(seasonSlug) {
  return `https://results.hyrox.com/${seasonSlug}/`;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Parse athlete rows from rendered HTML
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function parseAthletes(html, raceId, division, gender, seasonSlug, rawDropdownName) {
  const athletes = [];
  const seen = new Set();
  const liRegex = /<li[^>]*class="[^"]*list-group-item[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
  let match;

  while ((match = liRegex.exec(html)) !== null) {
    const block = match[1];
    const rankMatch = block.match(/type-place[^>]*>(\d+)<\/div>/i);
    const linkMatch = block.match(/href="([^"]*content=detail[^"]*)"[^>]*>([^<]+)<\/a>/i);
    const rawFullName = linkMatch ? linkMatch[2].trim() : '';
    const cleanFullName = rawFullName.replace(/\s*\([A-Za-z]{2,3}\)$/i, '').trim();

    const nationMatch = block.match(/class="nation__abbr"[^>]*>([A-Za-z]{2,3})</i)
      || block.match(/class="nation__icon"[^>]*title="([A-Za-z]{2,3})"/i)
      || rawFullName.match(/\(([A-Za-z]{2,3})\)$/)
      || block.match(/country-flag[^>]*title="([^"]+)"/i)
      || block.match(/type-nation[^>]*>([^<]+)<\/div>/i);

    const timeMatch = block.match(/type-time[^>]*>([\d:]+)<\/div>/i)
      || block.match(/(\d{1,2}:\d{2}:\d{2})/);
    const ageMatch = block.match(/type-age_class[^>]*>([^<]+)<\/div>/i);
    const bibMatch = block.match(/type-start_number[^>]*>([^<]+)<\/div>/i);

    if (!linkMatch) continue;
    if (!rankMatch && !timeMatch) continue;

    const rawDetailHref = linkMatch[1].replace(/&amp;/g, '&');
    const slug = seasonSlug || 'season-7';
    const cleanHref = rawDetailHref.startsWith('/') ? rawDetailHref.slice(1) : rawDetailHref;
    let detailUrl = rawDetailHref.startsWith('http')
      ? rawDetailHref
      : `https://results.hyrox.com/${slug}/${cleanHref}`;

    if (!detailUrl.includes('event_main_group=') && rawDropdownName) {
      detailUrl += (detailUrl.includes('?') ? '&' : '?') + `event_main_group=${encodeURIComponent(rawDropdownName)}`;
    }

    const dedupKey = `${cleanFullName.toLowerCase()}:::${detailUrl}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    athletes.push({
      race_id: raceId,
      full_name: cleanFullName,
      detail_url: detailUrl,
      overall_rank: rankMatch ? parseInt(rankMatch[1], 10) : null,
      total_time: timeMatch ? (Array.isArray(timeMatch) ? timeMatch[1] : timeMatch) : null,
      nationality: nationMatch ? nationMatch[1].trim().slice(0, 3).toUpperCase() : 'XX',
      age_group: ageMatch ? ageMatch[1].trim() : null,
      bib_number: bibMatch ? bibMatch[1].trim() : null,
      division,
      gender,
    });
  }
  return athletes;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Parse splits from athlete detail page HTML
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function timeToSeconds(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return 0;
  const parts = timeStr.trim().split(':').map(Number);
  if (parts.some(isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function secondsToTime(seconds) {
  if (isNaN(seconds) || seconds < 0) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function parseSplits(html) {
  const rowRegex = /<tr[^>]*>[\s\S]*?<th[^>]*>([\s\S]*?)<\/th>[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>[\s\S]*?<\/tr>/gi;
  const tableData = {};
  let rowMatch;
  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const key = rowMatch[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
    const val = rowMatch[2].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
    if (key && val) {
      tableData[key] = val;
    }
  }

  const getVal = (...keys) => {
    for (const k of keys) {
      for (const [tableKey, tableVal] of Object.entries(tableData)) {
        if (tableKey.toLowerCase().includes(k.toLowerCase()) && tableVal && tableVal !== '–' && tableVal !== '-' && tableVal !== '—') {
          return tableVal;
        }
      }
    }
    return null;
  };

  const getSplit = (keyword) => {
    const fromTable = getVal(keyword);
    if (fromTable) return fromTable;
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`${escaped}[\\s\\S]{0,300}?(\\d{1,2}:\\d{2}(?::\\d{2})?)`, 'i');
    const m = html.match(re);
    return m ? m[1] : null;
  };

  const bib = getVal('Bib Number', 'Startnummer', 'Bib');
  const ageGroup = getVal('Age Group', 'Altersklasse', 'AK');
  const nat = getVal('Nat', 'Nation', 'Country');
  const rankMW = getVal('Rank (M/W)', 'Gender Rank');
  const rankAG = getVal('Rank (AG)', 'Age Group Rank');

  const metaUpdates = {};
  if (bib && bib !== '–' && bib !== '-') metaUpdates.bib_number = bib;
  if (ageGroup && ageGroup !== '–' && ageGroup !== '-') metaUpdates.age_group = ageGroup;
  if (nat && nat !== '–' && nat !== '-' && nat !== 'XX') metaUpdates.nationality = nat;
  if (rankMW && !isNaN(parseInt(rankMW, 10))) metaUpdates.gender_rank = parseInt(rankMW, 10);
  if (rankAG && !isNaN(parseInt(rankAG, 10))) metaUpdates.age_group_rank = parseInt(rankAG, 10);

  const res = {
    ...metaUpdates,
    run_1: getSplit('Running 1'),
    skierg: getSplit('SkiErg'),
    run_2: getSplit('Running 2'),
    sled_push: getSplit('Sled Push'),
    run_3: getSplit('Running 3'),
    sled_pull: getSplit('Sled Pull'),
    run_4: getSplit('Running 4'),
    burpee_jumps: getSplit('Burpee'),
    run_5: getSplit('Running 5'),
    rowing: getSplit('Row'),
    run_6: getSplit('Running 6'),
    farmers_carry: getSplit('Farmers'),
    run_7: getSplit('Running 7'),
    sandbag_lunges: getSplit('Sandbag'),
    run_8: getSplit('Running 8'),
    wall_balls: getSplit('Wall Balls'),
    roxzone: getSplit('Roxzone'),
    // Elite lists show no finish time; the detail page has it as "Overall Time" (e.g. "53:47.18").
    detail_total_time: clockTime(tableData['Overall Time'] || tableData['Total'] || tableData['Finish Time']),
  };

  // If roxzone is missing or dash, calculate mathematically from Total Time - (8 Runs + 8 Workouts)
  if (!res.roxzone || res.roxzone === '–' || res.roxzone === '-') {
    const totalSec = timeToSeconds(tableData['Overall Time'] || tableData['Total'] || tableData['Finish Time']);
    const splits = [
      res.run_1, res.skierg, res.run_2, res.sled_push,
      res.run_3, res.sled_pull, res.run_4, res.burpee_jumps,
      res.run_5, res.rowing, res.run_6, res.farmers_carry,
      res.run_7, res.sandbag_lunges, res.run_8, res.wall_balls
    ].map(timeToSeconds);

    if (totalSec > 0 && splits.every(s => s > 0)) {
      const sumSplits = splits.reduce((a, b) => a + b, 0);
      const diff = totalSec - sumSplits;
      if (diff >= 0 && diff < totalSec) {
        res.roxzone = secondsToTime(diff);
      }
    }
  }

  return res;
}

// Scrape leaderboard by interacting with Mika Timing form
// (URL params alone don't work â€” the site needs form submit)
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function scrapeDivisionLeaderboard(page, seasonSlug, race, div, maxPages) {
  const athletes = [];
  const listUrl = `https://results.hyrox.com/${seasonSlug}/?pid=list`;
  let targetPages = maxPages || 99999;
  let totalNumAthletes = 0;
  let lastPageSignature = '';

  for (let p = 1; p <= targetPages; p++) {
    process.stdout.write(`   ðŸ“¥ [${div.label}] Page ${p}${targetPages < 50000 ? '/' + targetPages : ''} (${athletes.length} loaded)\r`);

    try {
      // On page 1: ensure we are on the list form, select fields, and submit
      if (p === 1) {
        // Ensure clean list page navigation at the start of every division
        await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.waitForSelector('select[name="event"] optgroup, select[name="event_main_group"] option', { state: 'attached', timeout: 15000 }).catch(() => {});

        const isModern = await page.locator('select[name="event"]').isVisible().catch(() => false);

        if (isModern) {
          // Season 8+ modern UI with <optgroup>
          const eventSelect = page.locator('select[name="event"]');
          if (await eventSelect.isVisible().catch(() => false)) {
            const raceYear = race.date ? race.date.split('-')[0] : (race.id.match(/\d{4}/)?.[0] || '');
            const targetValues = await page.evaluate(({ cityName, divEvent, rawDropdownName, raceYear }) => {
              const select = document.querySelector('select[name="event"]');
              if (!select) return null;
              const optgroups = Array.from(select.querySelectorAll('optgroup'));

              // Priority 1: Exact match on rawDropdownName (e.g. "2025 Stockholm")
              let og = null;
              if (rawDropdownName) {
                const target = rawDropdownName.toLowerCase().trim();
                og = optgroups.find(g => (g.getAttribute('label') || '').toLowerCase().trim() === target);
              }

              // Priority 2: Year-aware match (cityName AND raceYear)
              if (!og && raceYear) {
                const c = cityName.toLowerCase().trim();
                og = optgroups.find(g => {
                  const label = (g.getAttribute('label') || '').toLowerCase();
                  return label.includes(c) && label.includes(raceYear);
                });
              }

              // Priority 3: Fallback city name match
              if (!og) {
                const c = cityName.toLowerCase().trim();
                og = optgroups.find(g => {
                  const label = (g.getAttribute('label') || '').toLowerCase();
                  if (label.includes(c)) return true;
                  const cityParts = c.split(' ').filter(p => p.length > 2);
                  return cityParts.length > 0 && cityParts.every(part => label.includes(part));
                });
              }
              if (!og) return null;

              let options = Array.from(og.querySelectorAll('option'));
              const expectedEvent = divEvent.toUpperCase();

              // Fallback for orphan optgroups ("sonstige" / misc):
              // If division is HYROX DOUBLES or HYROX ADAPTIVE and not found in city optgroup,
              // check if it was placed into "sonstige" matching the race prefix
              const hasDivInCity = options.some(o => {
                const t = o.text.toUpperCase().trim();
                return t === expectedEvent || t.startsWith(`${expectedEvent} -`) || t.startsWith(`${expectedEvent} –`);
              });
              if (!hasDivInCity) {
                const primarySample = options[0]?.value || '';
                const codeMatch = primarySample.match(/_([A-Z0-9]{10,12})/);
                if (codeMatch) {
                  const racePrefix = codeMatch[1].slice(0, 11);
                  const miscGroups = optgroups.filter(g => {
                    const l = (g.getAttribute('label') || '').toLowerCase();
                    return l.includes('sonstige') || l.includes('other') || l.includes('misc');
                  });
                  for (const mg of miscGroups) {
                    const matchingOpts = Array.from(mg.querySelectorAll('option'))
                      .filter(o => o.value.includes(racePrefix));
                    options.push(...matchingOpts);
                  }
                }
              }

              // NOTE: OVERALL options are intentionally skipped.
              // Mika Timing's OVERALL page does not support sex filters (search[sex]=M/W),
              // causing 0 results. We always collect individual day waves (Fri/Sat/Sun) below.

              // 1. Standard single-day exact match
              const exactOpt = options.find(o => o.text.toUpperCase().trim() === expectedEvent);
              if (exactOpt) return [exactOpt.value];

              // 2. MASTER OVERALL WAVE: If an OVERALL option exists (e.g. "HYROX PRO - Overall" or "HPRO_BER26_OVERALL"),
              // it contains the authoritative combined leaderboard across all weekends/days.
              const overallOpt = options.find(o => {
                const t = o.text.toUpperCase().trim().replace(/[–—]/g, '-').replace(/\s+/g, ' ');
                const isCorporate = t.includes('COMPANY CHALLENGE') || t.includes('CORPORATE');
                if (!expectedEvent.includes('CORPORATE') && isCorporate) return false;
                return (
                  t === `${expectedEvent} - OVERALL` ||
                  t.startsWith(`${expectedEvent} - OVERALL`) ||
                  t.startsWith(`${expectedEvent} (OVERALL)`)
                );
              });
              if (overallOpt) return [overallOpt.value];

              // 3. Multi-Day Wave Collection
              // Gathers ALL day variants: "HYROX - Saturday", "HYROX - Sunday"
              // Explicitly EXCLUDES summary buckets ("Week I", "Week II", "Overall", "Corporate") to avoid double-counting.
              const waveOpts = options.filter(o => {
                const t = o.text.toUpperCase().trim();
                const isCorporate = t.includes('COMPANY CHALLENGE') || t.includes('CORPORATE');
                const isSummary = t.includes('OVERALL') ||
                  o.value.endsWith('_OVERALL') ||
                  t.includes('WEEK I') ||
                  t.includes('WEEK II') ||
                  t.includes('WEEK 1') ||
                  t.includes('WEEK 2') ||
                  t.includes('WEEKEND') ||
                  (!expectedEvent.includes('CORPORATE') && isCorporate);
                if (isSummary) return false;
                return (
                  t === expectedEvent ||
                  t.startsWith(`${expectedEvent} -`) ||
                  t.startsWith(`${expectedEvent} –`) ||
                  t.startsWith(`${expectedEvent} (`) ||
                  t.startsWith(`${expectedEvent} :`)
                );
              });

              return waveOpts.length > 0 ? waveOpts.map(o => o.value) : [];
            }, {
              cityName: race.city,
              divEvent: div.event,
              rawDropdownName: race.rawDropdownName,
              raceYear
            });

            if (targetValues && targetValues.length > 0) {
              console.log(`   🎯 [${div.label}] Matched ${targetValues.length} wave(s): ${targetValues.join(', ')}`);
              // Multi-Wave Loop:
              // - Standard events: targetValues=[singleValue] → same as before
              // - Multi-day events: targetValues=[Sat,Sun,WeekI...] → scrapes ALL waves
              const waveAthletes = [];
              let waveTotalCount = 0;

              for (const waveValue of targetValues) {
                await Promise.all([
                  page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {}),
                  page.evaluate(({ waveValue, sex }) => {
                    const form = document.querySelector('form#lbglobal, form[name="lbglobal"]') || document.querySelector('form');
                    if (form) {
                      if (sex && sex !== '%') {
                        let input = form.querySelector('input[name="search[sex]"]');
                        if (!input) {
                          input = document.createElement('input');
                          input.type = 'hidden';
                          input.name = 'search[sex]';
                          form.appendChild(input);
                        }
                        input.value = sex;
                      }
                      const select = form.querySelector('select[name="event"]');
                      if (select) select.value = waveValue;
                      form.submit();
                    }
                  }, { waveValue, sex: div.sex })
                ]);
                await sleep(1000);

                const waveLabel = await page.evaluate((v) => {
                  const opt = document.querySelector(`select[name="event"] option[value="${v}"]`);
                  return opt ? opt.text.trim() : v;
                }, waveValue).catch(() => waveValue);
                console.log(`\n      🌊 Wave: "${waveLabel}" (event=${waveValue}, sex=${div.sex || 'any'})`);

                // Paginate this wave
                let wavePageSig = '';
                let waveTargetPages = maxPages;
                let waveP = 1;

                try {
                  while (waveP <= waveTargetPages) {
                    let wHtml = '';

                    if (waveP === 1) {
                      // On Page 1: we just submitted the form in the browser
                      for (let r = 0; r < 8; r++) {
                        try {
                          wHtml = await page.content();
                          if (wHtml && wHtml.includes('list-group-item')) break;
                        } catch (e) {
                          await sleep(400);
                        }
                      }

                      // Math-based Target Pages Detection from Page 1:
                      const wTxt = await page.evaluate(() => document.querySelector('.list-info, .str_num, .list-field-header')?.innerText?.trim() || '').catch(() => '');
                      const mC = wTxt.match(/([\d,]+)\s+Result/i) || wTxt.match(/Results?[:\s]+([\d,]+)/i) || wTxt.match(/of\s+([\d,]+)/i);
                      const wCnt = mC ? parseInt(mC[1].replace(/,/g, ''), 10) : 0;
                      if (wCnt > 0) {
                        waveTotalCount += wCnt;
                        // Mika Timing serves 25 results per page
                        const calcPages = Math.ceil(wCnt / 25);
                        waveTargetPages = Math.min(calcPages, maxPages);
                        console.log(`      📊 [${div.label}] Detected ${wCnt.toLocaleString()} total results → Target: ${waveTargetPages} pages`);
                      }
                    } else {
                      // Page 2+: Direct URL navigation (Bypasses button clicking & DOM lag entirely)
                      const directUrl = `https://results.hyrox.com/${seasonSlug}/?page=${waveP}&event=${waveValue}&pid=list` + (div.sex && div.sex !== '%' ? `&search[sex]=${div.sex}` : '');

                      // Fast HTTP fetch attempt (takes ~300ms, 0 MB memory)
                      for (let attempt = 1; attempt <= 3; attempt++) {
                        try {
                          const res = await fetch(directUrl, {
                            headers: {
                              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                            }
                          });
                          if (res.ok) {
                            const text = await res.text();
                            if (text && text.includes('list-group-item')) {
                              wHtml = text;
                              break;
                            }
                          }
                        } catch (_) {
                          await sleep(400 * attempt);
                        }
                      }

                      // Fallback: If fetch failed, navigate Playwright page directly
                      if (!wHtml) {
                        await page.goto(directUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
                        wHtml = await page.content().catch(() => '');
                      }
                    }

                    if (!wHtml) {
                      console.warn(`      ⚠️ [${div.label}] Page ${waveP}: Empty HTML received after retries.`);
                      break;
                    }

                    let wPA = parseAthletes(wHtml, race.id, div.label, div.gender, seasonSlug, race.rawDropdownName);
                    if (wPA.length === 0) {
                      // Reached end of actual athletes
                      break;
                    }

                    // Dynamically check highest page link found in HTML in case list has more pages
                    const pageNumMatches = Array.from(wHtml.matchAll(/class=['"]silver-link['"][^>]*>(\d+)<\/a>/gi)).map(m => parseInt(m[1], 10));
                    const currMaxPage = pageNumMatches.length > 0 ? Math.max(...pageNumMatches) : 0;
                    if (currMaxPage > waveTargetPages) {
                      waveTargetPages = currMaxPage;
                    }

                    waveAthletes.push(...wPA);
                    console.log(`      📄 [${div.label}] Page ${waveP}${waveTargetPages < 50000 ? '/' + waveTargetPages : ''}: +${wPA.length} athletes (wave total: ${waveAthletes.length})`);
                    if (ATHLETE_LIMIT && waveAthletes.length >= ATHLETE_LIMIT) break;

                    if (waveP >= waveTargetPages) {
                      // Check if Next button is still active in HTML
                      const hasNext = wHtml.includes('pages-nav-button') && wHtml.includes('&gt;') && !wHtml.includes('class="pages-nav-button inactive"');
                      if (hasNext && wPA.length >= 20) {
                        waveTargetPages = waveP + 10;
                      } else {
                        break;
                      }
                    }

                    waveP++;
                    await sleep(150);
                  }
                } catch (waveErr) {
                  console.warn(`\n      ⚠️ [${div.label}] Wave pagination stopped at page ${waveP}:`, waveErr.message.slice(0, 100));
                } finally {
                  athletes.push(...waveAthletes);
                }

                // Go back to list page before next wave
                if (targetValues.indexOf(waveValue) < targetValues.length - 1) {
                  await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
                  await page.waitForSelector('select[name="event"] optgroup', { state: 'attached', timeout: 15000 }).catch(() => {});
                  await sleep(500);
                }
              }

              totalNumAthletes = waveTotalCount || athletes.length;
              console.log(`   🏁 [${div.label}] Complete: ${athletes.length} total athletes collected.`);
              break;
            } else {
              console.log(`   ⭕  [${div.label}] Not found in dropdown – skipping.`);
              break;
            }
          } else {
             console.log(`   â­ï¸  [${div.label}] Form event select not found â€” skipping.`);
             break;
          }

          // No need to look for visual sex select in modern UI, we injected it above.
        } else {
          // Legacy Season 7 UI (event_main_group & search[event])
          const mainGroupSelect = page.locator('select[name="event_main_group"]');
          if (await mainGroupSelect.isVisible().catch(() => false)) {
            const raceYear = race.date ? race.date.split('-')[0] : (race.id.match(/\d{4}/)?.[0] || '');
            const groupValue = await page.evaluate(({ cityName, raceName, rawDropdownName, raceYear }) => {
              const select = document.querySelector('select[name="event_main_group"]');
              if (!select) return null;
              const options = Array.from(select.options);

              // Priority 1: Exact match on rawDropdownName
              let opt = null;
              if (rawDropdownName) {
                const target = rawDropdownName.toLowerCase().trim();
                opt = options.find(o => o.text.toLowerCase().trim() === target);
              }

              // Priority 2: Year-aware match (cityName AND raceYear)
              if (!opt && raceYear) {
                const c = cityName.toLowerCase().trim();
                opt = options.find(o => {
                  const text = o.text.toLowerCase();
                  return text.includes(c) && text.includes(raceYear);
                });
              }

              // Priority 3: Fallback to city/race name
              if (!opt) {
                opt = options.find(o => {
                  const text = o.text.toLowerCase();
                  return text.includes(cityName.toLowerCase()) || (raceName && text.includes(raceName.toLowerCase()));
                });
              }
              return opt ? opt.value : null;
            }, { cityName: race.city, raceName: race.name, rawDropdownName: race.rawDropdownName, raceYear });

            if (groupValue) {
              await mainGroupSelect.selectOption(groupValue, { timeout: 3000 }).catch(() => { });
              await page.waitForTimeout(1000);
            }
          }

          if (div.sex !== '%') {
            const sexSelect = page.locator('select[name="search[sex]"]');
            if (await sexSelect.isVisible().catch(() => false)) {
              await sexSelect.selectOption(div.sex, { timeout: 2000 }).catch(() => { });
            }
          }

          const numSelect = page.locator('select[name="num_results"]');
          if (await numSelect.isVisible().catch(() => false)) {
            await numSelect.selectOption('100', { timeout: 2000 }).catch(() => { });
          }

          const eventSelect = page.locator('select[name="search[event]"]');
          if (await eventSelect.isVisible().catch(() => false)) {
            await eventSelect.selectOption({ value: div.event }, { timeout: 2000 }).catch(async () => {
              await eventSelect.selectOption({ label: div.event }, { timeout: 2000 }).catch(() => { });
            });
          }

          const submitBtn = page.locator('button[type="submit"], input[type="submit"]').first();
          if (await submitBtn.isVisible().catch(() => false)) {
            await Promise.all([
              page.waitForResponse(res => res.url().includes('ajax') || res.url().includes('pid=list'), { timeout: 3000 }).catch(() => {}),
              submitBtn.click()
            ]);
          } else {
            await page.evaluate(() => {
              const form = document.querySelector('form[name="form_lists_default"]');
              if (form) form.submit();
            });
            await page.waitForTimeout(3000);
          }
        }

        // Wait for results selector
        await page.waitForSelector('.list-active, .list-info, .list-field, .f-list_ranking, tbody tr, p.alert', { timeout: 4000 }).catch(() => { });
      } else {
        // Subsequent pages: check if disabled first
        const isNextDisabled = await page.locator(
          'li.pages-nav-button.inactive:has(a[aria-label="Next"]), ' +
          'li.pages-nav-button.disabled:has(a[aria-label="Next"]), ' +
          'li.pages-nav-button.inactive:has(a:has-text(">")), ' +
          'li.pages-nav-button.disabled:has(a:has-text(">")), ' +
          'a.silver-link.disabled:has-text(">")'
        ).isVisible().catch(() => false);
        if (isNextDisabled) break;

        let clicked = false;
        try {
          const numPageLink = page.locator(`.pagination a:text-is("${p}"), .pagination a:has-text("${p}"), a[data-silver*="page=${p}"], a[href*="page=${p}"]`).first();
          if (await numPageLink.isVisible({ timeout: 1500 }).catch(() => false)) {
            clicked = await numPageLink.click({ timeout: 5000, force: true }).then(() => true).catch(async () => {
              return await numPageLink.evaluate(el => { el.click(); return true; }).catch(() => false);
            });
          }
        } catch {}

        if (!clicked) {
          try {
            const nextBtn = page.locator('li.pages-nav-button:not(.inactive):not(.disabled) a[aria-label="Next"], li.pages-nav-button:not(.inactive):not(.disabled) a:has-text(">"), a.silver-link:not(.disabled):has-text(">"), a[aria-label="Next"]').first();
            if (await nextBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
              clicked = await nextBtn.click({ timeout: 5000, force: true }).then(() => true).catch(async () => {
                return await nextBtn.evaluate(el => { el.click(); return true; }).catch(() => false);
              });
            }
          } catch {}
        }

        if (clicked) {
          // Robust AJAX wait: wait until DOM signature changes from previous page
          let pageUpdated = false;
          for (let retry = 0; retry < 12; retry++) {
            await sleep(400);
            const checkHtml = await page.content();
            const checkPA = parseAthletes(checkHtml, race.id, div.label, div.gender, seasonSlug, race.rawDropdownName);
            const checkSig = checkPA.map(a => `${a.full_name}|${a.bib_number || ''}|${a.overall_rank || ''}`).join(';;');
            if (checkSig && checkSig !== lastPageSignature) {
              pageUpdated = true;
              break;
            }
          }
          if (!pageUpdated) await sleep(600);
        } else {
          break; // No more pages link found
        }
      }

      const html = await page.content();
      const pageAthletes = parseAthletes(html, race.id, div.label, div.gender, seasonSlug, race.rawDropdownName);

      if (pageAthletes.length === 0) {
        break;
      }

      // â”€â”€ Loop-Breaker: Check if page returned the exact same athletes as previous page â”€â”€
      const currentSig = pageAthletes.map(a => `${a.full_name}|${a.bib_number || ''}|${a.overall_rank || ''}`).join(';;');
      if (currentSig === lastPageSignature) {
        // Reached end of pagination (Mika Timing repeats last page when clicking beyond end)
        break;
      }
      lastPageSignature = currentSig;

      // On Page 1: Read total official attendance if explicitly stated in info headers
      if (p === 1) {
        const totalText = await page.evaluate(() => {
          const info = document.querySelector('.list-info, .str_num, .list-field-header');
          return info?.innerText?.trim() || '';
        }).catch(() => '');

        const matchCount = totalText.match(/([\d,]+)\s+Result/i) 
          || totalText.match(/Results?\s*[:\s]*([\d,]+)/i)
          || totalText.match(/of\s+([\d,]+)/i);
          
        totalNumAthletes = matchCount ? parseInt(matchCount[1].replace(/,/g, ''), 10) : 0;

        if (totalNumAthletes > 0 && pageAthletes.length > 0) {
          const exactPages = Math.ceil(totalNumAthletes / pageAthletes.length);
          targetPages = Math.min(exactPages, maxPages);
        } else {
          targetPages = maxPages; // Natural pagination: keeps going until no next-page link exists
        }
      }

      if (pageAthletes.length === 0) {
        const msg = totalNumAthletes === 0
          ? `â„¹ï¸  0 results â€” division may not exist in this season.`
          : `âš ï¸  ${totalNumAthletes} total but 0 rows parsed.`;
        process.stdout.write(`   ${msg}\n`);
        break;
      }

      athletes.push(...pageAthletes);

      // Stop if test limit reached
      if (ATHLETE_LIMIT && athletes.length >= ATHLETE_LIMIT) {
        process.stdout.write(`\n   ðŸ›‘ Reached test limit of ${ATHLETE_LIMIT} athletes. Stopping pagination.`);
        break;
      }

      // Stop if reached calculated target pages
      if (p >= targetPages) break;
      await sleep(600);

    } catch (err) {
      console.warn(`\n   âš ï¸  Error page ${p}:`, err.message.slice(0, 150));
      break;
    }
  }

  const uniqueMap = new Map();
  for (const a of athletes) {
    const key = `${a.full_name.toLowerCase()}:::${a.detail_url || a.bib_number || a.overall_rank}`;
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, a);
    }
  }
  const cleanAthletes = Array.from(uniqueMap.values());
  return { athletes: cleanAthletes, totalCount: totalNumAthletes || cleanAthletes.length };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Helper: Update official total race attendance
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function updateRaceAthleteCountLive(raceId, count) {
  if (IS_TEST || !count) return;
  try {
    await runQuery(`
      UPDATE hyrox_races
      SET athletes_count = MAX(COALESCE(athletes_count, 0), ${count}),
          updated_at = NOW()
      WHERE id = '${raceId}';
    `);
  } catch (_) { }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Scrape athlete detail page for splits
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function scrapeAthleteDetail(page, athlete, linkLocator) {
  try {
    if (linkLocator) {
      await linkLocator.click();
      await page.waitForLoadState('domcontentloaded');
      await page.waitForTimeout(1000);
      const html = await page.content();
      const splitsAndMeta = parseSplits(html);
      await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.waitForTimeout(500);
      return { ...athlete, ...splitsAndMeta };
    } else if (athlete.detail_url) {
      await page.goto(athlete.detail_url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      await page.waitForSelector('.detail-box, .f-list_ranking, table, [class*="box"]', { timeout: 3000 }).catch(() => { });
      const html = await page.content();
      return { ...athlete, ...parseSplits(html) };
    }
    return athlete;
  } catch (e) {
    return athlete;
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Batch upsert to Supabase
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function esc(val) {
  if (val === null || val === undefined) return 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

async function batchUpsert(athletes) {
  if (IS_TEST) {
    console.log(`   ðŸ§ª [DRY-RUN] Would upsert ${athletes.length} athletes.`);
    return true;
  }

  // Results the live sync already stored under their mika id are left alone: a name spelled another
  // way here would otherwise become a second row (scripts/lib/extra_results.mjs).
  const storedIdps = new Set();
  const raceIds = [...new Set(athletes.map((a) => a.race_id))];
  for (const raceId of raceIds) {
    const rows = await runQuery(`SELECT mika_idp FROM hyrox_athlete_results WHERE race_id = ${esc(raceId)} AND mika_idp IS NOT NULL`);
    for (const r of rows || []) storedIdps.add(String(r.mika_idp));
  }
  const before = athletes.length;
  athletes = prepareListResults(athletes, storedIdps);
  if (athletes.length < before) console.log(`   ↩️ ${before - athletes.length} result(s) already stored under their mika id; left as they are.`);
  if (!athletes.length) return true;

  // Deduplicate by conflict key (race_id, full_name, division) to prevent Postgres ERROR 21000
  const uniqueMap = new Map();
  for (const a of athletes) {
    const key = `${a.race_id}:::${a.full_name.toLowerCase()}:::${a.division}`;
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, a);
    }
  }
  const uniqueAthletes = Array.from(uniqueMap.values());

  let allChunksOk = true;
  const CHUNK = 50;
  for (let i = 0; i < uniqueAthletes.length; i += CHUNK) {
    const chunk = uniqueAthletes.slice(i, i + CHUNK);
    const rows = chunk.map((a) => `(
      ${esc(a.race_id)},   ${esc(a.full_name)},       ${esc(a.bib_number)},
      ${esc(a.nationality)}, ${esc(a.gender)},         ${esc(a.age_group)},   ${esc(a.division)},
      ${esc(a.total_time || a.detail_total_time)},  ${a.overall_rank ?? 'NULL'}, ${a.overall_rank ?? 'NULL'}, ${a.overall_rank ?? 'NULL'},
      ${esc(a.run_1)},  ${esc(a.run_2)},  ${esc(a.run_3)},  ${esc(a.run_4)},
      ${esc(a.run_5)},  ${esc(a.run_6)},  ${esc(a.run_7)},  ${esc(a.run_8)},
      ${esc(a.skierg)}, ${esc(a.sled_push)}, ${esc(a.sled_pull)}, ${esc(a.burpee_jumps)},
      ${esc(a.rowing)}, ${esc(a.farmers_carry)}, ${esc(a.sandbag_lunges)}, ${esc(a.wall_balls)},
      ${esc(a.roxzone)}, ${esc(a.mika_idp)}
    )`).join(',\n');

    const sql = `
      INSERT INTO hyrox_athlete_results (
        race_id, full_name, bib_number,
        nationality, gender, age_group, division,
        total_time, overall_rank, division_rank, age_group_rank,
        run_1, run_2, run_3, run_4, run_5, run_6, run_7, run_8,
        skierg, sled_push, sled_pull, burpee_jumps,
        rowing, farmers_carry, sandbag_lunges, wall_balls, roxzone, mika_idp
      ) VALUES ${rows}
      ON CONFLICT (race_id, full_name, division) DO UPDATE SET
        mika_idp         = COALESCE(hyrox_athlete_results.mika_idp, EXCLUDED.mika_idp),
        total_time       = EXCLUDED.total_time,
        overall_rank     = EXCLUDED.overall_rank,
        division_rank    = EXCLUDED.division_rank,
        age_group_rank   = EXCLUDED.age_group_rank,
        nationality      = EXCLUDED.nationality,
        gender           = EXCLUDED.gender,
        age_group        = EXCLUDED.age_group,
        run_1          = COALESCE(EXCLUDED.run_1,          hyrox_athlete_results.run_1),
        run_2          = COALESCE(EXCLUDED.run_2,          hyrox_athlete_results.run_2),
        run_3          = COALESCE(EXCLUDED.run_3,          hyrox_athlete_results.run_3),
        run_4          = COALESCE(EXCLUDED.run_4,          hyrox_athlete_results.run_4),
        run_5          = COALESCE(EXCLUDED.run_5,          hyrox_athlete_results.run_5),
        run_6          = COALESCE(EXCLUDED.run_6,          hyrox_athlete_results.run_6),
        run_7          = COALESCE(EXCLUDED.run_7,          hyrox_athlete_results.run_7),
        run_8          = COALESCE(EXCLUDED.run_8,          hyrox_athlete_results.run_8),
        skierg         = COALESCE(EXCLUDED.skierg,         hyrox_athlete_results.skierg),
        sled_push      = COALESCE(EXCLUDED.sled_push,      hyrox_athlete_results.sled_push),
        sled_pull      = COALESCE(EXCLUDED.sled_pull,      hyrox_athlete_results.sled_pull),
        burpee_jumps   = COALESCE(EXCLUDED.burpee_jumps,   hyrox_athlete_results.burpee_jumps),
        rowing         = COALESCE(EXCLUDED.rowing,         hyrox_athlete_results.rowing),
        farmers_carry  = COALESCE(EXCLUDED.farmers_carry,  hyrox_athlete_results.farmers_carry),
        sandbag_lunges = COALESCE(EXCLUDED.sandbag_lunges, hyrox_athlete_results.sandbag_lunges),
        wall_balls     = COALESCE(EXCLUDED.wall_balls,     hyrox_athlete_results.wall_balls),
        roxzone        = COALESCE(EXCLUDED.roxzone,        hyrox_athlete_results.roxzone),
        updated_at     = NOW();
    `;
    try {
      await runQuery(sql);
      process.stdout.write(`   ðŸ’¾ [${i + 1}â€“${Math.min(i + CHUNK, athletes.length)}/${athletes.length}] synced\r`);
    } catch (e) {
      console.error(`\n   âŒ Chunk [${i}â€“${i + CHUNK}] failed:`, e.message.slice(0, 200));
      allChunksOk = false;
    }
  }
  console.log('');
  return allChunksOk;
}

async function markDivisionSynced(raceId, division, count) {
  if (IS_TEST) return;
  try {
    await runQuery(`
      INSERT INTO hyrox_sync_log (race_id, division, athlete_count, synced_at)
      VALUES (${esc(raceId)}, ${esc(division)}, ${count}, NOW())
      ON CONFLICT (race_id, division) DO UPDATE SET
        athlete_count = EXCLUDED.athlete_count,
        synced_at = NOW();
    `);
  } catch (_) { }
}

async function getRaceTotalFromLog(raceId) {
  if (IS_TEST) return 0;
  try {
    const res = await runQuery(`
      SELECT COALESCE(SUM(athlete_count), 0) AS total
      FROM hyrox_sync_log WHERE race_id = ${esc(raceId)};
    `);
    return Array.isArray(res) && res[0] ? parseInt(res[0].total, 10) : 0;
  } catch (_) {
    return 0;
  }
}

async function initSyncLogTable() {
  if (IS_TEST) return;
  try {
    await runQuery(`
      CREATE TABLE IF NOT EXISTS hyrox_sync_log (
        race_id text NOT NULL,
        division text NOT NULL,
        athlete_count int NOT NULL,
        synced_at text DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (race_id, division)
      );
    `);

    if (FORCE_RESYNC) {
      if (FORCE_RACE) {
        console.log(`🧹 [FORCE RESYNC] Resetting sync checkpoints for race "${FORCE_RACE}"...`);
        await runQuery(`DELETE FROM hyrox_sync_log WHERE race_id ILIKE '%${FORCE_RACE}%';`);
      } else {
        console.log('🧹 [FORCE RESYNC] Resetting sync checkpoints to re-fetch 100% of athletes...');
        await runQuery(`TRUNCATE TABLE hyrox_sync_log;`);
      }
    }
  } catch (_) { }
}

async function getSyncProgress() {
  if (IS_TEST || FORCE_RESYNC) return new Set();
  try {
    // Only honor checkpoints if the race actually has real athletes in the database
    const res = await runQuery(`
      SELECT l.race_id, l.division 
      FROM hyrox_sync_log l
      INNER JOIN hyrox_races r ON r.id = l.race_id
      WHERE r.athletes_count > 100;
    `);
    const keys = Array.isArray(res) ? res.map((r) => `${r.race_id}::${r.division}`) : [];
    return new Set(keys);
  } catch (_) {
    return new Set();
  }
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Helper: Country mapper
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function getCountryByCity(city) {
  const c = city.toLowerCase();
  if (c.includes('london') || c.includes('manchester') || c.includes('birmingham') || c.includes('glasgow') || c.includes('cardiff')) return { name: 'United Kingdom', code: 'GB' };
  if (c.includes('berlin') || c.includes('munich') || c.includes('cologne') || c.includes('frankfurt') || c.includes('hamburg')) return { name: 'Germany', code: 'DE' };
  if (c.includes('paris') || c.includes('nice')) return { name: 'France', code: 'FR' };
  if (c.includes('athens')) return { name: 'Greece', code: 'GR' };
  if (c.includes('acapulco') || c.includes('cancun') || c.includes('guadalajara') || c.includes('mexico')) return { name: 'Mexico', code: 'MX' };
  if (c.includes('madrid') || c.includes('barcelona') || c.includes('valencia') || c.includes('malaga') || c.includes('bilbao') || c.includes('tenerife')) return { name: 'Spain', code: 'ES' };
  if (c.includes('milan') || c.includes('rome') || c.includes('rimini') || c.includes('turin')) return { name: 'Italy', code: 'IT' };
  if (c.includes('chiba') || c.includes('osaka') || c.includes('tokyo')) return { name: 'Japan', code: 'JP' };
  if (c.includes('istanbul') || c.includes('izmir')) return { name: 'Turkey', code: 'TR' };
  if (c.includes('jakarta')) return { name: 'Indonesia', code: 'ID' };
  if (c.includes('shanghai') || c.includes('beijing') || c.includes('shenzhen') || c.includes('chengdu') || c.includes('hangzhou')) return { name: 'China', code: 'CN' };
  if (c.includes('new york') || c.includes('chicago') || c.includes('miami') || c.includes('houston') || c.includes('atlanta') || c.includes('dallas') || c.includes('washington') || c.includes('los angeles') || c.includes('phoenix') || c.includes('las vegas')) return { name: 'United States', code: 'US' };
  if (c.includes('sydney') || c.includes('melbourne') || c.includes('brisbane') || c.includes('perth')) return { name: 'Australia', code: 'AU' };
  if (c.includes('singapore')) return { name: 'Singapore', code: 'SG' };
  if (c.includes('hong kong')) return { name: 'Hong Kong', code: 'HK' };
  if (c.includes('bangkok')) return { name: 'Thailand', code: 'TH' };
  if (c.includes('dubai') || c.includes('sharjah') || c.includes('abu dhabi')) return { name: 'United Arab Emirates', code: 'AE' };
  if (c.includes('shanghai') || c.includes('beijing') || c.includes('shenzhen') || c.includes('chengdu')) return { name: 'China', code: 'CN' };
  if (c.includes('incheon') || c.includes('seoul')) return { name: 'South Korea', code: 'KR' };
  if (c.includes('taipei')) return { name: 'Taiwan', code: 'TW' };
  if (c.includes('mumbai') || c.includes('delhi')) return { name: 'India', code: 'IN' };
  if (c.includes('cape town') || c.includes('johannesburg')) return { name: 'South Africa', code: 'ZA' };
  if (c.includes('toronto')) return { name: 'Canada', code: 'CA' };
  if (c.includes('amsterdam') || c.includes('rotterdam') || c.includes('maastricht') || c.includes('heerenveen')) return { name: 'Netherlands', code: 'NL' };
  if (c.includes('vienna')) return { name: 'Austria', code: 'AT' };
  if (c.includes('warsaw') || c.includes('katowice') || c.includes('poznan')) return { name: 'Poland', code: 'PL' };
  if (c.includes('copenhagen')) return { name: 'Denmark', code: 'DK' };
  if (c.includes('stockholm')) return { name: 'Sweden', code: 'SE' };
  return { name: 'International', code: 'XX' };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Master Verified Race Schedule (100% Official Tour Dates)
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const MASTER_RACE_DATES = {
  // 2025 Official Completed Dates (100% Verified)
  'las-vegas-2025': { date: '2025-02-01', end_date: '2025-02-02', status: 'completed' },
  'guadalajara-2025': { date: '2025-02-08', end_date: '2025-02-08', status: 'completed' },
  'bilbao-2025': { date: '2025-02-15', end_date: '2025-02-16', status: 'completed' },
  'glasgow-2025': { date: '2025-03-12', end_date: '2025-03-16', status: 'completed' },
  'malaga-2025': { date: '2025-03-21', end_date: '2025-03-23', status: 'completed' },
  'monterrey-2025': { date: '2025-04-05', end_date: '2025-04-05', status: 'completed' },
  'shanghai-2025': { date: '2025-04-05', end_date: '2025-04-05', status: 'completed' },
  'cologne-2025': { date: '2025-04-10', end_date: '2025-04-13', status: 'completed' },
  'warsaw-2025': { date: '2025-04-12', end_date: '2025-04-13', status: 'completed' },
  'sharjah-2025': { date: '2025-04-12', end_date: '2025-04-12', status: 'completed' },
  'taipei-2025': { date: '2025-04-12', end_date: '2025-04-12', status: 'completed' },
  'paris-2025': { date: '2025-10-22', end_date: '2025-10-26', status: 'completed' }, // Fitness Park HYROX Paris (April was paris-spring-2025)
  'miami-beach-2025': { date: '2025-04-19', end_date: '2025-04-19', status: 'completed' },
  'barcelona-2025': { date: '2025-04-25', end_date: '2025-04-27', status: 'completed' },
  'heerenveen-2025': { date: '2025-05-09', end_date: '2025-05-11', status: 'completed' },
  'berlin-2025': { date: '2025-05-16', end_date: '2025-05-18', status: 'completed' },
  'incheon-2025': { date: '2025-05-17', end_date: '2025-05-17', status: 'completed' },
  'bangkok-2025': { date: '2025-05-24', end_date: '2025-05-25', status: 'completed' },
  'cardiff-2025': { date: '2025-05-30', end_date: '2025-06-01', status: 'completed' },
  'new-york-2025': { date: '2025-05-30', end_date: '2025-06-01', status: 'completed' },
  'rimini-2025': { date: '2025-05-30', end_date: '2025-06-01', status: 'completed' },
  'riga-2025': { date: '2025-05-31', end_date: '2025-05-31', status: 'completed' },
  'world-championships-2025': { date: '2025-06-12', end_date: '2025-06-15', status: 'completed' },
  'sydney-2025': { date: '2025-07-04', end_date: '2025-07-06', status: 'completed' },
  'abu-dhabi-2025': { date: '2025-07-19', end_date: '2025-07-19', status: 'completed' },
  'delhi-2025': { date: '2025-07-19', end_date: '2025-07-19', status: 'completed' },
  'yokohama-2025': { date: '2025-08-09', end_date: '2025-08-09', status: 'completed' },
  'beijing-2025': { date: '2025-08-23', end_date: '2025-08-23', status: 'completed' },
  'perth-2025': { date: '2025-09-05', end_date: '2025-09-07', status: 'completed' },
  'mumbai-2025': { date: '2025-09-07', end_date: '2025-09-07', status: 'completed' },
  'maastricht-2025': { date: '2025-09-19', end_date: '2025-09-21', status: 'completed' },
  'sao-paulo-2025': { date: '2025-09-19', end_date: '2025-09-21', status: 'completed' },
  'oslo-2025': { date: '2025-09-26', end_date: '2025-09-28', status: 'completed' },
  'rome-2025': { date: '2025-09-26', end_date: '2025-09-28', status: 'completed' },
  'hamburg-2025': { date: '2025-10-02', end_date: '2025-10-05', status: 'completed' },
  'toronto-2025': { date: '2025-10-03', end_date: '2025-10-05', status: 'completed' },
  'geneva-2025': { date: '2025-10-11', end_date: '2025-10-12', status: 'completed' },
  'gdansk-2025': { date: '2025-10-11', end_date: '2025-10-12', status: 'completed' },
  'valencia-2025': { date: '2025-10-17', end_date: '2025-10-19', status: 'completed' },
  'birmingham-2025': { date: '2025-10-22', end_date: '2025-10-26', status: 'completed' },
  'atlanta-2025': { date: '2025-10-31', end_date: '2025-11-02', status: 'completed' },
  'stuttgart-2025': { date: '2025-10-31', end_date: '2025-11-02', status: 'completed' },
  'mexico-city-2025': { date: '2025-11-07', end_date: '2025-11-09', status: 'completed' },
  'dublin-2025': { date: '2025-11-12', end_date: '2025-11-16', status: 'completed' },
  'chicago-2025': { date: '2025-11-14', end_date: '2025-11-16', status: 'completed' },
  'bordeaux-2025': { date: '2025-11-20', end_date: '2025-11-23', status: 'completed' },
  'madrid-2025': { date: '2025-11-27', end_date: '2025-11-30', status: 'completed' },
  'utrecht-2025': { date: '2025-11-28', end_date: '2025-11-30', status: 'completed' },
  'singapore-2025': { date: '2025-11-29', end_date: '2025-11-30', status: 'completed' },
  'johannesburg-i-2025': { date: '2025-03-01', end_date: '2025-03-01', status: 'completed' }, // season 24/25; November is johannesburg-fall-2025
  'rio-de-janeiro-2025': { date: '2025-11-29', end_date: '2025-11-29', status: 'completed' },
  'london-excel-2025': { date: '2025-12-04', end_date: '2025-12-07', status: 'completed' },
  'verona-2025': { date: '2025-12-05', end_date: '2025-12-07', status: 'completed' },
  'melbourne-2025': { date: '2025-12-11', end_date: '2025-12-14', status: 'completed' },
  'gent-2025': { date: '2025-12-12', end_date: '2025-12-14', status: 'completed' },
  'stockholm-2025': { date: '2025-12-18', end_date: '2025-12-21', status: 'completed' },

  // 2026 Official Completed Dates (Seasons 25/26 & 26/27)
  'berlin-2026': { date: '2026-05-22', end_date: '2026-05-31', status: 'completed' },
  'london-olympia-2026': { date: '2026-05-29', end_date: '2026-05-31', status: 'completed' },
  'buenos-aires-2026': { date: '2026-06-13', end_date: '2026-06-14', status: 'completed' },
  'new-york-2026': { date: '2026-05-28', end_date: '2026-06-07', status: 'completed' },
  'rimini-2026': { date: '2026-05-28', end_date: '2026-05-31', status: 'completed' },
  'johannesburg-2026': { date: '2026-02-28', end_date: '2026-03-01', status: 'completed' },
  'riga-2026': { date: '2026-05-30', end_date: '2026-05-31', status: 'completed' },
  'lyon-2026': { date: '2026-02-21', end_date: '2026-02-22', status: 'completed' },
  'barcelona-2026': { date: '2026-05-14', end_date: '2026-05-17', status: 'completed' },
  'heerenveen-2026': { date: '2026-04-18', end_date: '2026-04-19', status: 'completed' },
  'incheon-2026': { date: '2026-03-28', end_date: '2026-03-29', status: 'completed' },
  'ottawa-2026': { date: '2026-04-11', end_date: '2026-04-12', status: 'completed' },
  'puebla-2026': { date: '2026-03-21', end_date: '2026-03-22', status: 'completed' },
  'shanghai-2026': { date: '2026-04-11', end_date: '2026-04-12', status: 'completed' },
  'helsinki-2026': { date: '2026-05-09', end_date: '2026-05-10', status: 'completed' },
  'hong-kong-2026': { date: '2026-05-08', end_date: '2026-05-10', status: 'completed' },
  'cardiff-2026': { date: '2026-04-29', end_date: '2026-05-04', status: 'completed' },
  'lisboa-2026': { date: '2026-05-01', end_date: '2026-05-03', status: 'completed' },
  'paris-gp-2026': { date: '2026-04-23', end_date: '2026-04-27', status: 'completed' },
  'sao-paulo-2026': { date: '2026-04-25', end_date: '2026-04-25', status: 'completed' },
  'warsaw-2026': { date: '2026-03-28', end_date: '2026-03-29', status: 'completed' },
  'cologne-2026': { date: '2026-04-09', end_date: '2026-04-12', status: 'completed' },
  'malaga-2026': { date: '2026-04-11', end_date: '2026-04-12', status: 'completed' },
  'rotterdam-2026': { date: '2026-04-03', end_date: '2026-04-05', status: 'completed' },
  'monterrey-2026': { date: '2026-02-21', end_date: '2026-02-22', status: 'completed' },
  'brisbane-2026': { date: '2026-02-14', end_date: '2026-02-15', status: 'completed' },
  'bengaluru-2026': { date: '2026-02-07', end_date: '2026-02-08', status: 'completed' },
  'wuhan-2026': { date: '2026-01-17', end_date: '2026-01-18', status: 'completed' },
  'miami-2026': { date: '2026-02-21', end_date: '2026-02-22', status: 'completed' },
  'cape-town-1-2026': { date: '2026-02-07', end_date: '2026-02-08', status: 'completed' },
  'bologna-2026': { date: '2026-01-31', end_date: '2026-02-01', status: 'completed' },
  'singapore-2026': { date: '2026-01-24', end_date: '2026-01-25', status: 'completed' },
  'houston-2026': { date: '2026-03-13', end_date: '2026-03-15', status: 'completed' },
  'mechelen-2026': { date: '2026-03-06', end_date: '2026-03-08', status: 'completed' },
  'bangkok-1-2026': { date: '2026-01-10', end_date: '2026-01-11', status: 'completed' },
  'ottawa-2026': { date: '2026-04-11', end_date: '2026-04-12', status: 'completed' },
  'beijing-2026': { date: '2026-01-10', end_date: '2026-01-11', status: 'completed' },
  'toulouse-2026': { date: '2026-02-14', end_date: '2026-02-15', status: 'completed' },
  'glasgow-2026': { date: '2026-03-06', end_date: '2026-03-08', status: 'completed' },
  'cancun-2026': { date: '2026-01-31', end_date: '2026-02-01', status: 'completed' },
  'copenhagen-2026': { date: '2026-03-20', end_date: '2026-03-22', status: 'completed' },
  'washington-dc-2026': { date: '2026-03-20', end_date: '2026-03-22', status: 'completed' },
  'taipei-2026': { date: '2026-01-24', end_date: '2026-01-25', status: 'completed' },
  'fortaleza-2026': { date: '2026-01-17', end_date: '2026-01-18', status: 'completed' },
  'las-vegas-2026': { date: '2026-04-24', end_date: '2026-04-26', status: 'completed' },
  'katowice-2026': { date: '2026-02-20', end_date: '2026-02-22', status: 'completed' },
  'istanbul-1-2026': { date: '2026-01-17', end_date: '2026-01-18', status: 'completed' },
  'nice-2026': { date: '2026-04-17', end_date: '2026-04-19', status: 'completed' },
  'bilbao-2026': { date: '2026-02-13', end_date: '2026-02-15', status: 'completed' },
  'guadalajara-2026': { date: '2026-01-24', end_date: '2026-01-25', status: 'completed' },
  'vienna-2026': { date: '2026-02-06', end_date: '2026-02-08', status: 'completed' },
  'phoenix-2026': { date: '2026-01-30', end_date: '2026-02-01', status: 'completed' },
  'auckland-2026': { date: '2026-01-31', end_date: '2026-02-01', status: 'completed' },
  'osaka-2026': { date: '2026-01-17', end_date: '2026-01-18', status: 'completed' },
  'turin-2026': { date: '2026-01-30', end_date: '2026-02-01', status: 'completed' },
  'amsterdam-2026': { date: '2026-01-23', end_date: '2026-01-25', status: 'completed' },
  'manchester-2026': { date: '2026-01-16', end_date: '2026-01-18', status: 'completed' },
  'st-gallen-2026': { date: '2026-01-09', end_date: '2026-01-11', status: 'completed' },

  // Season 9 (26/27) Kickoff Weekend
  'athens-2026': { date: '2026-09-04', end_date: '2026-09-06', status: 'completed' },
  'acapulco-2026': { date: '2026-09-04', end_date: '2026-09-06', status: 'completed' },
  'tenerife-2026': { date: '2026-09-04', end_date: '2026-09-06', status: 'completed' },
  'washington-dc-sep-2026': { date: '2026-09-04', end_date: '2026-09-07', status: 'completed' },

  // 2026 Future / Upcoming
  'stockholm-2026': { date: '2026-12-10', end_date: '2026-12-13', status: 'upcoming' },
  'world-championships-stockholm-2026': { date: '2026-06-18', end_date: '2026-06-21', status: 'completed' },
  'emea-london-olympia-2026': { date: '2026-03-24', end_date: '2026-03-29', status: 'completed' },
  'munich-spring-2023': { date: '2023-03-04', end_date: '2023-03-04', status: 'completed' },
  'chicago-north-american-open-championship-2023': { date: '2023-02-11', end_date: '2023-02-11', status: 'completed' },
};

// Real dates already in hyrox_races (from the official calendar or an earlier fix), used for races
// missing from MASTER_RACE_DATES so they don't fall back to a YYYY-12-31 placeholder.
// Dropdown entries whose race is stored under another id (or that never had results): registering
// them again would bring back empty copies in the race list.
const DUPLICATE_RACE_IDS = new Set([
  'rotterdam-2025', // results are under rotterdam-spring-2025
  'apac-championship-brisbane-2026', // results are under brisbane-2026
  'beijing-i-2026', // results are under beijing-2026
  'paris-1-2025', // mika season-7 "2025 Paris 1" is paris-spring-2025 (scripts/dedupe_races.mjs)
]);

// Race ids stored in hyrox_races (any date). A dropdown label that maps to none of these and has no
// known date is not registered: it would get a YYYY-12-31 placeholder date and, if it is another
// name for a stored race, a second copy of that race's results (london-excel-2026, d-sseldorf-2026,
// 28 Dec 2026). Such labels are listed in the run summary for a person to map (OWN_IDS) or date
// (MASTER_RACE_DATES).
let storedRaceIds = null;
async function loadStoredRaceIds() {
  if (storedRaceIds) return storedRaceIds;
  const rows = await runQuery('SELECT id FROM hyrox_races');
  storedRaceIds = new Set((rows || []).map((r) => String(r.id)));
  return storedRaceIds;
}
const unknownRaceLabels = [];

const isPlaceholderDate = (d) => !d || String(d).slice(5, 10) === '12-31';
let knownRaceDates = null;
async function loadKnownRaceDates() {
  if (knownRaceDates) return knownRaceDates;
  knownRaceDates = {};
  try {
    const rows = await runQuery(`SELECT id, date, end_date FROM hyrox_races WHERE date IS NOT NULL AND date NOT LIKE '%-12-31%'`);
    for (const r of rows || []) {
      const date = String(r.date).slice(0, 10);
      const end = isPlaceholderDate(r.end_date) ? date : String(r.end_date).slice(0, 10);
      knownRaceDates[r.id] = { date, end_date: end };
    }
  } catch (e) {
    console.warn('   ⚠️ Could not load saved race dates:', e.message.slice(0, 100));
  }
  return knownRaceDates;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Helper: Dynamically discover official races from site
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function discoverOfficialRaces(page, seasonSlug, seasonLabel) {
  const url = `https://results.hyrox.com/${seasonSlug}/?pid=list`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('select[name="event"] optgroup, select[name="event_main_group"]', { state: 'attached', timeout: 15000 }).catch(() => { });

  const raceOptions = await page.evaluate(() => {
    // Format A (Season 7): select[name="event_main_group"]
    const select = document.querySelector('select[name="event_main_group"]');
    if (select && select.options.length > 1) {
      return Array.from(select.options)
        .map((opt) => opt.textContent?.trim())
        .filter((t) => t && t !== 'All' && t !== '%');
    }

    // Format B (Season 8 / 9): select[name="event"] optgroup labels
    const optgroups = Array.from(document.querySelectorAll('select[name="event"] optgroup'));
    if (optgroups.length > 0) {
      const labels = optgroups
        .map((og) => og.getAttribute('label')?.trim())
        .filter((t) => t && !t.toLowerCase().includes('sonstige') && t !== 'All' && t !== '%');
      return Array.from(new Set(labels));
    }

    return [];
  });

  const today = new Date().toISOString().slice(0, 10);
  const savedDates = await loadKnownRaceDates();
  // When the stored ids cannot be read, register nothing new (never guess).
  const stored = await loadStoredRaceIds().catch((e) => {
    console.warn('   ⚠️ Could not read stored race ids; new races are not registered this run:', e.message.slice(0, 100));
    return null;
  });

  return raceOptions.map((rawName) => {
    const match = rawName.match(/^(\d{4})\s+(.+)$/);
    const year = match ? match[1] : '2025';
    const cityName = match ? match[2] : rawName;
    const cleanCity = citySlug(cityName);
    let raceId = pickRaceId(cityName, year, (id) => Boolean(MASTER_RACE_DATES[id] || savedDates[id]));
    if (cleanCity === 'washington-dc' && seasonLabel === '26/27') {
      raceId = `washington-dc-sep-${year}`;
    }
    // Same "<city>-<year>" as another race of that year: give these their own id.
    const OWN_IDS = {
      '25/26|2026 Stockholm': ['world-championships-stockholm-2026', 'HYROX World Championships Stockholm 2026'],
      '22/23|2023 München': ['munich-spring-2023', 'HYROX München Spring 2023'],
      // The calendar stored the December 2026 ExCel race as london-2026; mika's label adds "Excel".
      '26/27|2026 London Excel': ['london-2026', 'HYROX London Excel 2026'],
    };
    const own = OWN_IDS[`${seasonLabel}|${rawName}`];
    if (own) raceId = own[0];
    const country = getCountryByCity(cityName);

    const master = MASTER_RACE_DATES[raceId] || savedDates[raceId] || {};
    const exactDate = master.date || `${year}-12-31`;
    const exactEndDate = master.end_date || exactDate;
    const status = master.status || (exactDate > today ? 'upcoming' : 'completed');
    const raceName = own ? own[1] : (cleanCity === 'washington-dc' && seasonLabel === '26/27')
      ? `HYROX Washington DC September ${year}`
      : `HYROX ${cityName} ${year}`;

    // Unknown race with no real date: do not create it (see storedRaceIds).
    if (!MASTER_RACE_DATES[raceId] && !savedDates[raceId] && !(stored && stored.has(raceId))) {
      unknownRaceLabels.push({ season: seasonLabel, label: rawName, id: raceId });
      console.warn(`   ⚠️ "${rawName}" (${seasonLabel}) -> ${raceId}: no stored race and no known date; not registered.`);
      return null;
    }

    return {
      id: raceId,
      name: raceName,
      rawDropdownName: rawName,
      city: cityName,
      country: country.name,
      country_code: country.code,
      date: exactDate,
      end_date: exactEndDate,
      season: seasonLabel,
      status: status,
    };
  }).filter((race) => race && !DUPLICATE_RACE_IDS.has(race.id));
}

async function upsertRaceHeader(race) {
  if (IS_TEST) return;
  const sql = `
    INSERT INTO hyrox_races (id, name, city, country, country_code, date, end_date, season, status, athletes_count)
    VALUES (
      ${esc(race.id)}, ${esc(race.name)}, ${esc(race.city)},
      ${esc(race.country)}, ${esc(race.country_code)}, ${esc(race.date)},
      ${esc(race.end_date)}, ${esc(race.season)}, ${esc(race.status)}, 0
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      city = EXCLUDED.city,
      country = EXCLUDED.country,
      country_code = EXCLUDED.country_code,
      date = CASE 
        WHEN EXCLUDED.date::text NOT LIKE '%12-31' THEN EXCLUDED.date 
        WHEN hyrox_races.date IS NOT NULL AND hyrox_races.date::text NOT LIKE '%12-31' THEN hyrox_races.date 
        ELSE EXCLUDED.date 
      END,
      end_date = CASE 
        WHEN EXCLUDED.end_date::text NOT LIKE '%12-31' THEN EXCLUDED.end_date 
        WHEN hyrox_races.end_date IS NOT NULL AND hyrox_races.end_date::text NOT LIKE '%12-31' THEN hyrox_races.end_date 
        ELSE EXCLUDED.end_date 
      END,
      season = EXCLUDED.season,
      status = EXCLUDED.status,
      updated_at = NOW();
  `;
  try {
    await runQuery(sql);
  } catch (e) {
    console.warn(`   âš ï¸ Race header upsert failed for ${race.id}:`, e.message.slice(0, 100));
  }
}

async function updateRaceAthleteCount(raceId) {
  if (IS_TEST) return 0;
  try {
    // 🛡️ Automatic Dedup Shield: Ensure no summary-bucket clones exist for this race
    await runQuery(`
      DELETE FROM hyrox_athlete_results
      WHERE race_id = ${esc(raceId)}
        AND division IN ('HYROX MEN', 'HYROX WOMEN')
        AND id IN (
          SELECT a_open.id
          FROM hyrox_athlete_results a_open
          JOIN hyrox_athlete_results a_pro
            ON a_open.race_id = a_pro.race_id
           AND a_open.full_name = a_pro.full_name
           AND a_open.total_time = a_pro.total_time
           AND a_open.overall_rank = a_pro.overall_rank
          WHERE a_open.race_id = ${esc(raceId)}
            AND a_open.division IN ('HYROX MEN', 'HYROX WOMEN')
            AND a_pro.division IN ('HYROX PRO MEN', 'HYROX PRO WOMEN')
            AND a_open.id != a_pro.id
        );
    `);

    const res = await runQuery(`
      SELECT COALESCE(sum(count * (CASE WHEN division LIKE '%RELAY%' THEN 4 WHEN division LIKE '%DOUBLES%' THEN 2 ELSE 1 END)), 0) as total
      FROM (
        SELECT division, count(*) as count 
        FROM hyrox_athlete_results 
        WHERE race_id = ${esc(raceId)} 
        GROUP BY division
      ) s;
    `);
    const total = res && res[0] ? parseInt(res[0].total || 0, 10) : 0;
    if (total > 0) {
      await runQuery(`
        UPDATE hyrox_races
        SET athletes_count = ${total}
        WHERE id = ${esc(raceId)};
      `);
      console.log(`   📊 Calculated authentic human attendance: ${total.toLocaleString()} athletes (saved to hyrox_races)`);
      return total;
    }
  } catch (e) {
    console.warn(`   ⚠️ Could not update race total for ${raceId}:`, e.message.slice(0, 100));
  }
  return 0;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// MAIN
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
async function main() {
  const seasonsToRun = FORCE_SEASON
    ? SEASONS.filter((s) => s.slug === FORCE_SEASON)
    : SEASONS.filter((s) => !s.onlyWhenForced);

  // Launch headless Chromium browser
  console.log('ðŸŒ Launching Chromium browser (Stealth Mode)...');
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-infobars',
      '--window-size=1920,1080',
      '--disable-dev-shm-usage',
      '--disable-gpu',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  });

  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
    ignoreHTTPSErrors: true,
  });

  const page = await context.newPage();

  // Mask webdriver
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  console.log('   âœ… Browser ready.\n');

  // 1. Sync official calendar (exact dates, venues, images) - run on main job or standalone
  if (!FORCE_SEASON && !FORCE_RACE && !IS_TEST) {
    try {
      await syncOfficialCalendar(page);
    } catch (err) {
      console.warn('âš ï¸  Calendar sync error (proceeding to results):', err.message);
    }
  }

  let totalAthletes = 0;
  let totalSplits = 0;
  const racesSummary = [];

  try {
    await initSyncLogTable();
    const syncedDivisions = await getSyncProgress();
    if (syncedDivisions.size > 0) {
      console.log(`⚡ [SMART RESUME] Found ${syncedDivisions.size} race-divisions already synced in DB.\n`);
    }

    for (const season of seasonsToRun) {
      console.log(`\n${'â”€'.repeat(60)}`);
      console.log(`ðŸ—“ï¸  Season: ${season.label} (${season.slug})`);
      console.log('â”€'.repeat(60));

      console.log(`ðŸ” Discovering official races from results.hyrox.com/${season.slug}...`);
      const allSeasonRaces = await discoverOfficialRaces(page, season.slug, season.label);
      let seasonRaces = allSeasonRaces.filter(r => r.status === 'completed');
      
      if (FORCE_RACE) {
        seasonRaces = allSeasonRaces.filter(r => 
          r.name.toLowerCase().includes(FORCE_RACE.toLowerCase()) || 
          r.city.toLowerCase().includes(FORCE_RACE.toLowerCase()) ||
          r.id.toLowerCase().includes(FORCE_RACE.toLowerCase())
        );
        console.log(`   ðŸŽ¯ Filtered to specific race: "${FORCE_RACE}" (${seasonRaces.length} matching)`);
      } else {
        console.log(`   ✅ Found ${allSeasonRaces.length} official races. Filtered to ${seasonRaces.length} completed races.\n`);
      }

      // Register all discovered official races upfront into hyrox_races calendar
      if (!IS_TEST && !FORCE_RACE && allSeasonRaces.length > 0) {
        console.log(`   📋 Registering all ${allSeasonRaces.length} official race calendar entries into hyrox_races...`);
        for (const r of allSeasonRaces) {
          await upsertRaceHeader(r);
        }
        console.log(`   ✅ All ${allSeasonRaces.length} race headers saved to database.\n`);
      }

      if (seasonRaces.length === 0) {
        console.log(`   â„¹ï¸  No matching races found for ${season.label} â€” skipping.\n`);
        continue;
      }

      for (const race of seasonRaces) {
        console.log('\n' + '='.repeat(60));
        console.log(`🏟️  Race: ${race.name} (ID: ${race.id})`);
        console.log(`📅  Dates: ${race.date} to ${race.end_date || race.date} | Status: ${race.status}`);
        console.log('='.repeat(60));
        await upsertRaceHeader(race);

        // Save all wave codes of this race's season-page optgroup into race_codes as soon as
        // the race appears on the timing site (including upcoming/live races).
        if (!IS_DRY_RUN && turso) {
          // Only the optgroup whose label is exactly this race's label, and only when that label is
          // unique on the page: a city/year guess can pick "2026 London Excel" for London, and two
          // races with the same label (spring/fall) would overwrite each other's codes.
          const groupWaveCodes = await page.evaluate(({ rawDropdownName }) => {
            if (!rawDropdownName) return [];
            const select = document.querySelector('select[name="event"]');
            if (!select) return [];
            const optgroups = Array.from(select.querySelectorAll('optgroup'));
            const target = rawDropdownName.toLowerCase().trim();
            const exact = optgroups.filter(g => (g.getAttribute('label') || '').toLowerCase().trim() === target);
            if (exact.length !== 1) return [];
            const options = Array.from(exact[0].querySelectorAll('option')).map(o => o.value).filter(Boolean);
            // "sonstige"/other groups hold extra waves of the same race days: add those whose race-day
            // code (the part after the division prefix) is EXACTLY one of this group's days. A shorter
            // prefix would also catch neighbouring races (LR3MS4JI19E0 … LR3MS4JI19EF).
            const day = (v) => String(v).toUpperCase().split('_').slice(1).join('_');
            const days = new Set(options.map(day).filter(Boolean));
            for (const mg of optgroups) {
              const l = (mg.getAttribute('label') || '').toLowerCase();
              if (!l.includes('sonstige') && !l.includes('other') && !l.includes('misc')) continue;
              for (const o of Array.from(mg.querySelectorAll('option'))) {
                if (o.value && days.has(day(o.value))) options.push(o.value);
              }
            }
            return options;
          }, { rawDropdownName: race.rawDropdownName }).catch(() => []);

          if (groupWaveCodes.length > 0) {
            const { written } = await upsertRaceCodes(turso, {
              raceId: race.id,
              season: season.slug,
              codes: groupWaveCodes,
            });
            if (written > 0) console.log(`   🏷️ Saved ${written} race_codes for ${race.id}`);
          }
        }

        if (race.status === 'upcoming' && !FORCE_RACE) {
          // Check if Mika Timing actually has results for this event before skipping
          const hasResults = await page.evaluate(({ rawDropdownName }) => {
            const select = document.querySelector('select[name="event"]');
            if (!select) return false;
            const og = Array.from(select.querySelectorAll('optgroup'))
              .find(g => (g.getAttribute('label') || '').toLowerCase().trim() === (rawDropdownName || '').toLowerCase().trim());
            return og ? og.querySelectorAll('option').length > 0 : false;
          }, { rawDropdownName: race.rawDropdownName }).catch(() => false);

          if (hasResults) {
            const candidateOpts = await page.evaluate(({ rawDropdownName }) => {
              const select = document.querySelector('select[name="event"]');
              const og = Array.from(select.querySelectorAll('optgroup'))
                .find(g => (g.getAttribute('label') || '').toLowerCase().trim() === (rawDropdownName || '').toLowerCase().trim());
              if (!og) return [];
              const opts = Array.from(og.querySelectorAll('option'));
              // Prioritize standard open HYROX or HYROX PRO over ADAPTIVE/RELAY
              opts.sort((a, b) => {
                const aMain = (a.text.includes('HYROX -') || a.text.includes('HYROX PRO')) ? -1 : 1;
                const bMain = (b.text.includes('HYROX -') || b.text.includes('HYROX PRO')) ? -1 : 1;
                return aMain - bMain;
              });
              return opts.slice(0, 3).map(o => o.value);
            }, { rawDropdownName: race.rawDropdownName }).catch(() => []);

            for (const optVal of candidateOpts) {
              await page.goto(`https://results.hyrox.com/${season.slug}/?event=${optVal}&pid=list&num_results=1`, { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
              const count = await page.evaluate(() => document.querySelectorAll('li.list-group-item:not(.list-group-header)').length).catch(() => 0);
              if (count > 0) {
                console.log(`   🔥 Active results found on Mika Timing! Auto-promoting "${race.name}" from upcoming to completed.`);
                race.status = 'completed';
                if (race.date === `${race.id.match(/\d{4}/)?.[0] || '2026'}-12-31`) {
                  const today = new Date().toISOString().slice(0, 10);
                  race.date = today;
                  race.end_date = today;
                }
                await upsertRaceHeader(race);
                break;
              }
            }
          }

          if (race.status === 'upcoming') {
            console.log(`   ⏩ Upcoming race — skipping division scraping (calendar already synced).`);
            continue;
          }
        }

        let raceTotal = 0;
        let attendanceSum = 0;

        const divisionsToRun = FORCE_DIV 
          ? DIVISIONS.filter(d => d.label.toLowerCase().includes(FORCE_DIV.toLowerCase()) || d.event.toLowerCase().includes(FORCE_DIV.toLowerCase()))
          : DIVISIONS;

        for (const div of divisionsToRun) {
          const divKey = `${race.id}::${div.label}`;
          if (syncedDivisions.has(divKey) && !FORCE_RESYNC) {
            console.log(`\n   ⏩ [DIVISION SYNCED] ${div.label} — already completed in database, skipping.`);
            continue;
          }

          console.log(`\n   📋 ${div.label}`);

          const { athletes, totalCount } = await scrapeDivisionLeaderboard(page, season.slug, race, div, MAX_PAGES);
          attendanceSum += (totalCount || 0);
          console.log(`\n   âœ… ${athletes.length} athletes found`);

          if (athletes.length === 0) {
            console.log(`   â­ï¸  No results found in ${div.label} â€” checking next division.`);
            continue;
          }

          // Fetch splits and rich profile metadata for all athletes
          const splitsLimit = Math.min(DEEP_SPLITS_LIMIT, athletes.length);
          if (splitsLimit > 0) {
            console.log(`   ⚡ Fetching all 17 splits & profile details for ${splitsLimit} athletes...`);
            const links = page.locator('a[href*="content=detail"]');
            for (let i = 0; i < splitsLimit; i++) {
              process.stdout.write(`   ⚡ [${i + 1}/${splitsLimit}] ${athletes[i].full_name}...\r`);
              const linkLocator = i < await links.count() ? links.nth(i) : null;
              athletes[i] = await scrapeAthleteDetail(page, athletes[i], linkLocator);
            }
          }

          if (IS_TEST) {
            try {
              const { writeFileSync } = await import('fs');
              writeFileSync('athletes_sample.json', JSON.stringify(athletes.slice(0, Math.max(50, splitsLimit)), null, 2));
              console.log(`\n   💾 Saved enriched sample athletes to athletes_sample.json (with Bibs, Age Groups, Real Nations & Splits!)`);
            } catch (_) {}
          }

          const success = await batchUpsert(athletes);
          if (success) {
            await markDivisionSynced(race.id, div.label, athletes.length);
            raceTotal += athletes.length;
            totalAthletes += athletes.length;
            totalSplits += splitsLimit;
          } else {
            console.warn(`   âš ï¸ ${div.label} partially failed â€” will retry this division next run.`);
          }

          await sleep(300);
        }

        if (raceTotal > 0 || attendanceSum > 0) {
          const trueTotal = await updateRaceAthleteCount(race.id);
          if (!IS_TEST) await refreshRaceDivisionCounts(turso, race.id);
          console.log(`🏆 [${race.name}] Finished processing all divisions! Total verified human attendance: ${(trueTotal || raceTotal).toLocaleString()} athletes.\n`);
          racesSummary.push({ name: race.name, athletes: trueTotal || raceTotal });
        }
        await sleep(300);
      }
    }
  } finally {
    await browser.close();
    console.log('\nðŸŒ Browser closed.');
  }

  console.log('\n' + '='.repeat(68));
  console.log('  ðŸŽ‰ Sync Complete!');
  console.log(`  ðŸ‘¤ Athletes upserted : ${totalAthletes.toLocaleString()}`);
  console.log(`  âš¡ Splits fetched    : ${totalSplits.toLocaleString()}`);
  console.log(`  ðŸŸï¸  Races processed   : ${racesSummary.length}`);
  if (IS_TEST) console.log('  ðŸ§ª DRY-RUN â€” nothing written to DB.');
  console.log('='.repeat(68));
  racesSummary.forEach((r) => console.log(`   â€¢ ${r.name}: ${r.athletes} athletes`));
  if (unknownRaceLabels.length) {
    const lines = [
      `### Races on results.hyrox.com that were not registered (${unknownRaceLabels.length})`,
      'No stored race and no known date. Map the label to its race (OWN_IDS in sync_events.mjs) or add its dates (MASTER_RACE_DATES).',
      '',
      ...unknownRaceLabels.map((u) => `- ${u.season} "${u.label}" -> ${u.id}`),
      '',
    ];
    console.log('\n' + lines.join('\n'));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
}

main().catch((err) => {
  console.error('\nðŸ’¥ Fatal:', err.message);
  process.exit(1);
});



