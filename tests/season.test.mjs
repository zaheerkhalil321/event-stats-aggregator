import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seasonOfDate, seasonLabelOfSlug, raceInSeason } from '../scripts/lib/season.mjs';
import { pickRace } from '../scripts/sync_race_codes.mjs';

test('seasonOfDate splits the year in late June', () => {
  assert.equal(seasonOfDate('2026-01-10'), '25/26');
  assert.equal(seasonOfDate('2026-06-18'), '25/26');
  assert.equal(seasonOfDate('2025-06-28'), '25/26');
  assert.equal(seasonOfDate('2026-10-17'), '26/27');
  assert.equal(seasonOfDate(null), null);
});

test('seasonLabelOfSlug maps mika season pages', () => {
  assert.equal(seasonLabelOfSlug('season-7'), '24/25');
  assert.equal(seasonLabelOfSlug('season-9'), '26/27');
  assert.equal(seasonLabelOfSlug('x'), null);
});

test('raceInSeason: placeholder or missing dates do not rule a race out', () => {
  assert.equal(raceInSeason({ date: '2026-04-25' }, '26/27'), false);
  assert.equal(raceInSeason({ date: '2026-12-31' }, '25/26'), true);
  assert.equal(raceInSeason({}, '25/26'), true);
  assert.equal(raceInSeason({ date: '2026-04-25' }, null), true);
});

test('pickRace keeps a season-page group inside its season', () => {
  const races = [
    { id: 'sao-paulo-2026', name: 'HYROX Sao Paulo 2026', city: 'São Paulo', date: '2026-04-25' },
    { id: 'valencia-2025', name: 'HYROX Valencia 2025', city: 'Valencia', date: '2025-10-17' },
    { id: 'valencia-spring-2025', name: 'HYROX Valencia Spring 2025', city: 'Valencia', date: '2025-03-08' },
  ];
  assert.equal(pickRace('2026 Sao Paulo', races, 'season-8').race.id, 'sao-paulo-2026');
  assert.equal(pickRace('2026 Sao Paulo', races, 'season-9'), null);
  assert.equal(pickRace('2025 Valencia', races, 'season-7').race.id, 'valencia-spring-2025');
  assert.equal(pickRace('2025 Valencia', races, 'season-8').race.id, 'valencia-2025');
});
