import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseEventPage } from '../sync_upcoming.mjs';

const page = (title, links) => `<html><head><title>${title}</title></head><body>${links.join('')}</body></html>`;
const a = (href, text) => `<a class="w-btn" href="${href}"><span>${text}</span></a>`;

describe('event page: sponsor and ticket link', () => {
  it('reads the title sponsor and the athlete ticket link (Manchester)', () => {
    const html = page('Creapure HYROX Manchester | HYROX', [
      a('https://hyrox.com/race-for-impact-charity-tickets/', 'Charity'),
      a('https://gb.hyrox.com/event/hyrox-manchester-season-26-27-mn4iut?useEmbed=true', 'Athlete Tickets'),
      a('https://gb.hyrox.com/event/hyrox-manchester-season-26-27-mn4iut?useEmbed=true', 'Spectator Tickets &amp; Add on'),
    ]);
    assert.deepEqual(parseEventPage(html), { sponsor_name: 'Creapure', registration_url: 'https://gb.hyrox.com/event/hyrox-manchester-season-26-27-mn4iut' });
  });
  it('takes ticket shops on other HYROX domains (Noida)', () => {
    const html = page('Muscleblaze HYROX Noida | HYROX', [a('https://india.hyrox.co.in/event/hyrox-noida-season-26-27-a017mu', 'BUY TICKETS HERE')]);
    assert.equal(parseEventPage(html).registration_url, 'https://india.hyrox.co.in/event/hyrox-noida-season-26-27-a017mu');
  });
  it('has no sponsor when the title starts with HYROX, and no link when there is none', () => {
    assert.deepEqual(parseEventPage(page('HYROX Youngstars Berlin | HYROX', [])), { sponsor_name: null, registration_url: null });
  });
});
