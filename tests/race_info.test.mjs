import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanVenue } from '../scripts/lib/race_info.mjs';

describe('cleanVenue', () => {
  it('drops the "Event Location:" label', () => {
    assert.equal(cleanVenue('Event Location: Strawberry Arena, Råsta Strandväg 1, 169 79 Solna, Sweden.'), 'Strawberry Arena, Råsta Strandväg 1, 169 79 Solna, Sweden.');
    assert.equal(cleanVenue('event location:5115 Race Ct, Denver'), '5115 Race Ct, Denver');
  });
  it('turns placeholders into null and keeps real text', () => {
    assert.equal(cleanVenue('Event Location: VENUE INFORMATION COMING SOON'), null);
    assert.equal(cleanVenue('TBC'), null);
    assert.equal(cleanVenue(null), null);
    assert.equal(cleanVenue('Messeallee 1, 76287 Rheinstetten, Germany'), 'Messeallee 1, 76287 Rheinstetten, Germany');
  });
});
