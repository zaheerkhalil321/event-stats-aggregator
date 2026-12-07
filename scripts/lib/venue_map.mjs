/**
 * Finds official HYROX venue/course map links (PDF or image) on hyrox.com event pages
 * and uploads them to the private Cloudflare R2 bucket via AWS SigV4 (pure node:crypto,
 * zero extra dependencies).
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ASSET_EXT_RE = /\.(pdf|png|jpe?g|webp)(?:[?#]|$)/i;
const STRONG_MAP_RE = /(?:venue[\s_-]*map|course[\s_-]*map)/i;
const UPLOAD_YEAR_RE = /\/wp-content\/uploads\/(20\d{2})\//i;
const FILENAME_YEAR_RE = /(?:^|[^0-9])(20[2-3]\d)(?:[^0-9]|$)/;

const CONTENT_TYPES = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

export function contentTypeForExt(ext) {
  return CONTENT_TYPES[String(ext || '').toLowerCase().replace(/^\./, '')] ?? 'application/octet-stream';
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function stripTags(html) {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function getAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3] ?? null;
  return raw ? decodeHtmlEntities(raw.trim()) : null;
}

function normalizeUrl(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `https://hyrox.com${trimmed}`;
  return null;
}

function inferYear(url) {
  const uploadMatch = UPLOAD_YEAR_RE.exec(url);
  if (uploadMatch) return Number(uploadMatch[1]);
  const lastSeg = url.split('/').pop() ?? '';
  const fileMatch = FILENAME_YEAR_RE.exec(lastSeg);
  return fileMatch ? Number(fileMatch[1]) : null;
}

/**
 * Finds the best official venue/course map link (PDF or image) in a hyrox.com event page's HTML.
 * Returns { url, kind: 'pdf' | 'image', ext: 'pdf' | 'png' | 'jpg' | 'jpeg' | 'webp', year } or null.
 */
export function findVenueMapLink(html) {
  if (!html) return null;
  const candidates = [];

  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(html)) !== null) {
    const attrs = match[1];
    const innerText = stripTags(match[2]);
    const url = normalizeUrl(getAttr(attrs, 'href'));
    if (!url) continue;

    const extMatch = ASSET_EXT_RE.exec(url);
    if (!extMatch) continue;
    const ext = extMatch[1].toLowerCase();
    const kind = ext === 'pdf' ? 'pdf' : 'image';

    const urlMatches = STRONG_MAP_RE.test(url);
    const textMatches = STRONG_MAP_RE.test(innerText);
    if (!urlMatches && !textMatches) continue;

    let score = 10;
    if (urlMatches) score += 20;
    if (textMatches) score += 15;
    if (kind === 'pdf') score += 5;
    if (/^https?:\/\/(?:www\.)?hyrox\.com\//i.test(url)) score += 10;

    candidates.push({ url, kind, ext, year: inferYear(url), score });
  }

  const imgRe = /<img\b([^>]*)>/gi;
  while ((match = imgRe.exec(html)) !== null) {
    const attrs = match[1];
    const url = normalizeUrl(getAttr(attrs, 'src') || getAttr(attrs, 'data-src'));
    if (!url) continue;

    const extMatch = ASSET_EXT_RE.exec(url);
    if (!extMatch) continue;
    const ext = extMatch[1].toLowerCase();
    if (ext === 'pdf') continue;

    const alt = getAttr(attrs, 'alt') ?? '';
    const urlMatches = STRONG_MAP_RE.test(url);
    const altMatches = STRONG_MAP_RE.test(alt);
    if (!urlMatches && !altMatches) continue;

    let score = 5;
    if (urlMatches) score += 20;
    if (altMatches) score += 10;
    if (/^https?:\/\/(?:www\.)?hyrox\.com\//i.test(url)) score += 10;

    candidates.push({ url, kind: 'image', ext, year: inferYear(url), score });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  const { url, kind, ext, year } = candidates[0];
  return { url, kind, ext, year };
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

/**
 * Signs and executes an S3 PUT to Cloudflare R2 using AWS Signature Version 4.
 * Never logs credentials.
 */
export async function uploadToR2({
  accountId,
  bucket,
  accessKeyId,
  secretAccessKey,
  key,
  body,
  contentType = 'application/octet-stream',
  now = new Date(),
  fetchImpl = fetch,
}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const cleanKey = String(key).replace(/^\/+/, '');
  const encodedPath = `/${encodeURIComponent(bucket)}/${cleanKey.split('/').map(encodeURIComponent).join('/')}`;
  const url = `https://${host}${encodedPath}`;

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';
  const payloadHash = sha256Hex(buf);

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'PUT',
    encodedPath,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetchImpl(url, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(buf.byteLength),
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    },
    body: buf,
  });

  if (!res.ok) {
    throw new Error(`R2 PUT ${cleanKey} failed (HTTP ${res.status})`);
  }
  return { ok: true, key: cleanKey, bytes: buf.byteLength };
}

/**
 * Converts page 1 of a PDF buffer into a crisp PNG buffer using `pdftoppm` (poppler-utils).
 * Scales the longest side to at most `scaleTo` pixels (default 2400) so huge print-size PDFs
 * (like 2215x1864mm venue posters) become fast, sharp web/mobile PNGs (~1-2 MB) instead of 20 MB bitmaps.
 */
export async function convertPdfToPng(pdfBuffer, { scaleTo = 2400, execFileImpl = execFileAsync } = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hyrox-pdf-'));
  const inFile = path.join(tmpDir, 'map.pdf');
  const outPrefix = path.join(tmpDir, 'map');
  try {
    await fs.writeFile(inFile, pdfBuffer);
    await execFileImpl('pdftoppm', [
      '-png',
      '-f', '1',
      '-l', '1',
      '-scale-to', String(scaleTo),
      '-singlefile',
      inFile,
      outPrefix,
    ]);
    return await fs.readFile(`${outPrefix}.png`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

const CITY_ALIASES = {
  dusseldorf: ['dusseldorf', 'duesseldorf'],
  duesseldorf: ['dusseldorf', 'duesseldorf'],
  lisboa: ['lisboa', 'lisbon'],
  lisbon: ['lisboa', 'lisbon'],
  'mexico city': ['mexico', 'mexicocity', 'cdmx'],
  'rio de janeiro': ['rio', 'riodejaneiro'],
  'abu dhabi': ['abudhabi', 'abu'],
  'kuala lumpur': ['kualalumpur', 'kl'],
  'hong kong': ['hongkong', 'hk'],
  'new york': ['newyork', 'nyc'],
  'cape town': ['capetown'],
  'las vegas': ['lasvegas', 'vegas'],
  'los angeles': ['losangeles', 'la'],
  'sao paulo': ['saopaulo'],
  'poznan': ['poznan'],
  'koln': ['koln', 'koeln', 'cologne'],
  'cologne': ['koln', 'koeln', 'cologne'],
  'munchen': ['munchen', 'muenchen', 'munich'],
  'munich': ['munchen', 'muenchen', 'munich'],
  'wien': ['wien', 'vienna'],
  'vienna': ['wien', 'vienna'],
  'zurich': ['zurich', 'zuerich'],
  'genf': ['genf', 'geneva'],
  'geneva': ['genf', 'geneva'],
  'malaga': ['malaga'],
};

function stripAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function cityTokensForRace(race) {
  const rawCity = stripAccents(race.city || '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const slugBase = stripAccents(race.id || '')
    .replace(/-\d{4}$/, '')
    .replace(/-(?:youngstars|nov|oct|dec|jan|feb|mar|apr|may|jun|jul|aug|sep|spring|fall|winter|gp|excel|i|ii|1|2)$/g, '')
    .replace(/-/g, ' ')
    .trim();

  const keys = new Set();
  for (const cand of [rawCity, slugBase]) {
    if (!cand) continue;
    const aliases = CITY_ALIASES[cand];
    if (aliases) {
      for (const a of aliases) keys.add(a);
    } else {
      const compact = cand.replace(/\s+/g, '');
      if (compact.length >= 4) keys.add(compact);
      for (const part of cand.split(/\s+/)) {
        if (part.length >= 4 && !['hyrox', 'city', 'world', 'championships', 'open', 'pro'].includes(part)) {
          keys.add(part);
        }
      }
    }
  }
  return [...keys];
}

/**
 * Fetches VenueMap / CourseMap media items from hyrox.com's public WordPress Media Library.
 * Returns normalized items: [{ url, ext, kind, date, filename }].
 */
export async function fetchWpMediaVenueMaps({ fetchImpl = fetch, userAgent = 'HYROXResultsAPI/1.0', maxPages = 5 } = {}) {
  const seen = new Map();
  for (const query of ['VenueMap', 'CourseMap']) {
    for (let page = 1; page <= maxPages; page++) {
      const url = `https://hyrox.com/wp-json/wp/v2/media?search=${encodeURIComponent(query)}&per_page=100&page=${page}`;
      const res = await fetchImpl(url, { headers: { 'User-Agent': userAgent } });
      if (!res.ok) break;
      const arr = await res.json();
      if (!Array.isArray(arr) || arr.length === 0) break;
      for (const item of arr) {
        const src = String(item?.source_url || '').trim();
        const extMatch = ASSET_EXT_RE.exec(src);
        if (!extMatch) continue;
        const filename = src.split('/').pop() || '';
        if (!STRONG_MAP_RE.test(filename)) continue;
        const ext = extMatch[1].toLowerCase();
        seen.set(src, {
          url: src,
          ext,
          kind: ext === 'pdf' ? 'pdf' : 'image',
          date: String(item?.date || '').slice(0, 10),
          filename,
          year: inferYear(src),
        });
      }
      if (arr.length < 100) break;
    }
  }
  return [...seen.values()];
}

/**
 * Strictly matches a race against WordPress Media Library VenueMap/CourseMap items:
 *   1. Youngstars separation: HYS / Youngstars files only match Youngstars races (and vice versa).
 *   2. City match: normalized filename must contain the race's city token.
 *   3. Date proximity: WP upload date must be within [-60 days, +14 days] of race.date
 *      so multi-edition cities (e.g. Barcelona Nov 2026 vs Spring 2026) never cross-match.
 */
export function matchWpMediaForRace(race, mediaItems) {
  if (!race?.date || !Array.isArray(mediaItems) || !mediaItems.length) return null;
  const raceMs = Date.parse(String(race.date).slice(0, 10));
  if (!Number.isFinite(raceMs)) return null;

  const isYoungstars = /youngstars/i.test(String(race.id || '')) || /youngstars/i.test(String(race.name || ''));
  const cityTokens = cityTokensForRace(race);
  if (!cityTokens.length) return null;

  const DAY_MS = 86_400_000;
  let best = null;

  for (const item of mediaItems) {
    const fileNorm = stripAccents(item.filename).replace(/[^a-z0-9]/g, '');
    const itemIsYoungstars = /(?:^|[^a-z])(?:hys|youngstars)(?:[^a-z]|$)/i.test(stripAccents(item.filename));
    if (isYoungstars !== itemIsYoungstars) continue;

    if (!cityTokens.some((tok) => fileNorm.includes(tok))) continue;

    const itemMs = Date.parse(item.date);
    if (!Number.isFinite(itemMs)) continue;
    const diffDays = (itemMs - raceMs) / DAY_MS;
    if (diffDays < -60 || diffDays > 14) continue;

    // Prefer closest upload date before/near the race; break ties preferring PDF/PNG
    const score = -Math.abs(diffDays) + (item.ext === 'pdf' ? 0.5 : item.ext === 'png' ? 0.3 : 0);
    if (!best || score > best.score) {
      best = { item, score };
    }
  }

  return best ? best.item : null;
}
